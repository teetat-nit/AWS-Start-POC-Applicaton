import {
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
  CfnOutput,
  Annotations,
  aws_certificatemanager as acm,
  aws_cloudfront as cloudfront,
  aws_cloudfront_origins as origins,
  aws_dynamodb as dynamodb,
  aws_ec2 as ec2,
  aws_ecr_assets as ecrAssets,
  aws_ecs as ecs,
  aws_elasticloadbalancingv2 as elbv2,
  aws_events as events,
  aws_iam as iam,
  aws_kms as kms,
  aws_logs as logs,
  aws_pipes as pipes,
  aws_s3 as s3,
  aws_s3_deployment as s3deploy,
  aws_secretsmanager as secretsmanager,
  aws_sqs as sqs,
  IgnoreMode,
  Validations,
} from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import { existsSync } from 'node:fs';
import * as path from 'node:path';

export type Hosting = 'cloudfront' | 'alb';

export interface PocStackProps extends StackProps {
  /** Used in resource names and descriptions, e.g. "happy-path". */
  projectName: string;
  envName: string;
  /** Secrets Manager secret name holding {"clientId": "...", "clientSecret": "..."}. Omit to disable Google login. */
  googleSecretName?: string;
  /** ACM certificate (same region) for an HTTPS ALB listener. With apiOriginDomain, CloudFront talks to the ALB over TLS. */
  albCertificateArn?: string;
  /** DNS name pointing at the ALB that matches albCertificateArn, e.g. api-origin.dev.example.com. */
  apiOriginDomain?: string;
  /**
   * "cloudfront" (default): CloudFront + S3 for the SPA; the ALB only serves requests that came through CloudFront.
   * "alb": TEMPORARY, dev only. No CloudFront or S3: the identity container also serves the SPA and the ALB is the
   * public endpoint over plain HTTP. For accounts that cannot create CloudFront resources yet.
   */
  hosting?: Hosting;
  /** Comma-separated emails that get the admin role when they first sign in (first-time setup). */
  bootstrapAdminEmails?: string;
}

const REPO_ROOT = path.join(__dirname, '..', '..');
const WEB_DIST = path.join(REPO_ROOT, 'apps', 'web', 'dist');
const WEB_DIR_IN_IMAGE = '/repo/apps/web/dist'; // built by the web-build stage of apps/api/Dockerfile
const ORIGIN_HEADER = 'X-Origin-Verify';
/** Pinned ADOT collector (OpenTelemetry for AWS). Bump deliberately: public.ecr.aws/aws-observability/aws-otel-collector */
const ADOT_IMAGE = 'public.ecr.aws/aws-observability/aws-otel-collector:v0.51.0';
const EVENT_SOURCE = 'happy-path.sales';

interface ServiceSpec {
  id: 'Identity' | 'Sales';
  serviceName: string;
  dockerfile: string;
  port: number;
  healthPath: string;
  environment: Record<string, string>;
  secrets?: Record<string, ecs.Secret>;
}

/**
 * One stack per environment:
 *   Browser -> CloudFront ─┬─ /*            -> S3 (React SPA, private, OAC)
 *                          └─ /api/*        -> ALB ─┬─ /api/sales/* -> Sales service    -> Orders table ─► stream ─► Pipe ─► EventBridge
 *                                                   └─ /api/*       -> Identity service -> Identity table, KMS (token signing)
 * Each Fargate task runs an ADOT collector sidecar: traces -> X-Ray, metrics -> CloudWatch (EMF).
 * Same origin for SPA and APIs, so session cookies are first-party and no CORS is needed.
 *
 * hosting=alb (dev only): Browser -> ALB (HTTP) -> same two services; the identity service also serves the SPA.
 */
export class PocStack extends Stack {
  private readonly removalPolicy: RemovalPolicy;
  private readonly isProd: boolean;

  constructor(scope: Construct, id: string, props: PocStackProps) {
    super(scope, id, props);
    this.isProd = props.envName === 'prod';
    this.removalPolicy = this.isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    const viaAlb = props.hosting === 'alb';
    if (viaAlb && props.envName !== 'dev') {
      throw new Error('hosting=alb (no CloudFront, plain HTTP) is only allowed for env=dev');
    }
    const useTlsToOrigin = !viaAlb && Boolean(props.albCertificateArn && props.apiOriginDomain);
    const prefix = `${props.projectName}-${props.envName}`;

    // ---------- Network ----------
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: this.isProd ? 2 : 1,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'app', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
      ],
      gatewayEndpoints: { DynamoDb: { service: ec2.GatewayVpcEndpointAwsService.DYNAMODB } },
    });
    vpc.addFlowLog('FlowLog', {
      destination: ec2.FlowLogDestination.toCloudWatchLogs(this.logGroup('FlowLogs')),
    });

    // ---------- Data (one table per service: services never share storage) ----------
    const identityTable = this.table('IdentityTable', 1);
    const ordersTable = this.table('OrdersTable', 3, dynamodb.StreamViewType.NEW_IMAGE);

    // ---------- Token signing (asymmetric KMS key: the private key never leaves KMS) ----------
    const signingKey = new kms.Key(this, 'TokenSigningKey', {
      description: `${prefix}: signs access tokens (ES256). Services verify with the public key only.`,
      keySpec: kms.KeySpec.ECC_NIST_P256,
      keyUsage: kms.KeyUsage.SIGN_VERIFY,
      alias: `alias/${prefix}-token-signing`,
      removalPolicy: this.removalPolicy,
      pendingWindow: Duration.days(7),
    });

    // ---------- Events: transactional outbox -> EventBridge ----------
    const bus = this.eventPipeline(prefix, ordersTable);

    // ---------- Secrets ----------
    // Shared secret CloudFront sends to the ALB so the ALB only serves traffic that came through CloudFront.
    // Resolved by CloudFormation at deploy time ({{resolve:secretsmanager:...}}); the value is never in the template.
    const originVerifyValue = viaAlb
      ? undefined
      : new secretsmanager.Secret(this, 'OriginVerifySecret', {
          description: 'Header value CloudFront adds to /api/* requests; ALB rejects requests without it',
          generateSecretString: { passwordLength: 48, excludePunctuation: true },
        }).secretValue.unsafeUnwrap();
    const googleSecret = props.googleSecretName
      ? secretsmanager.Secret.fromSecretNameV2(this, 'GoogleOAuthSecret', props.googleSecretName)
      : undefined;

    // ---------- Load balancer ----------
    const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', { vpc, internetFacing: true, dropInvalidHeaderFields: true });
    const forbidden = elbv2.ListenerAction.fixedResponse(403, { contentType: 'text/plain', messageBody: 'Forbidden' });
    const listener = useTlsToOrigin
      ? alb.addListener('Https', {
          port: 443,
          certificates: [acm.Certificate.fromCertificateArn(this, 'AlbCert', props.albCertificateArn!)],
          sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
          defaultAction: forbidden,
        })
      : alb.addListener('Http', { port: 80, ...(viaAlb ? {} : { defaultAction: forbidden }) });

    // ---------- Web hosting ----------
    const distribution = originVerifyValue
      ? this.createCloudFrontHosting(props, alb, originVerifyValue, useTlsToOrigin)
      : undefined;
    const publicUrl = distribution ? `https://${distribution.distributionDomainName}` : `http://${alb.loadBalancerDnsName}`;
    if (viaAlb) {
      Annotations.of(this).addWarningV2(
        'poc:alb-hosting',
        'hosting=alb: no CloudFront, the app is served over plain HTTP from the ALB. Temporary dev-only mode.',
      );
    }

    // ---------- Services on ECS Fargate ----------
    const cluster = new ecs.Cluster(this, 'Cluster', { vpc, containerInsightsV2: ecs.ContainerInsights.ENABLED });
    const otelMetricsLogGroup = this.logGroup('OtelMetrics', `/${props.projectName}/${props.envName}/otel-metrics`);
    const common = {
      NODE_ENV: 'production',
      APP_PUBLIC_URL: publicUrl,
      DB_DRIVER: 'dynamodb',
      AWS_REGION: this.region,
      AUTH_KMS_KEY_ID: signingKey.keyArn,
      TRUST_PROXY_HOPS: viaAlb ? '1' : '2', // ALB (+ CloudFront)
    };

    const identitySecrets: Record<string, ecs.Secret> = {};
    if (googleSecret) {
      identitySecrets.GOOGLE_CLIENT_ID = ecs.Secret.fromSecretsManager(googleSecret, 'clientId');
      identitySecrets.GOOGLE_CLIENT_SECRET = ecs.Secret.fromSecretsManager(googleSecret, 'clientSecret');
    }
    const identity = this.service(cluster, otelMetricsLogGroup, props, {
      id: 'Identity',
      serviceName: 'identity',
      dockerfile: 'apps/api/Dockerfile',
      port: 3000,
      healthPath: '/api/health',
      environment: {
        ...common,
        PORT: '3000',
        IDENTITY_TABLE_NAME: identityTable.tableName,
        BOOTSTRAP_ADMIN_EMAILS: props.bootstrapAdminEmails ?? '',
        ...(viaAlb ? { SERVE_WEB_DIR: WEB_DIR_IN_IMAGE } : {}),
      },
      secrets: identitySecrets,
    });
    identityTable.grantReadWriteData(identity.taskDefinition.taskRole);
    signingKey.grant(identity.taskDefinition.taskRole, 'kms:Sign', 'kms:GetPublicKey');

    const sales = this.service(cluster, otelMetricsLogGroup, props, {
      id: 'Sales',
      serviceName: 'sales',
      dockerfile: 'apps/orders/Dockerfile',
      port: 3001,
      healthPath: '/api/sales/health',
      environment: { ...common, PORT: '3001', ORDERS_TABLE_NAME: ordersTable.tableName, CURRENCY: 'THB', TAX_RATE_BPS: '700' },
    });
    ordersTable.grantReadWriteData(sales.taskDefinition.taskRole);
    signingKey.grant(sales.taskDefinition.taskRole, 'kms:GetPublicKey'); // verify only: it can never sign

    // ---------- Routing: /api/sales/* -> sales, everything else -> identity ----------
    const viaCloudFront = originVerifyValue ? [elbv2.ListenerCondition.httpHeader(ORIGIN_HEADER, [originVerifyValue])] : [];
    this.route(listener, 'Sales', sales, 3001, '/api/sales/health', {
      priority: 5,
      conditions: [...viaCloudFront, elbv2.ListenerCondition.pathPatterns(['/api/sales/*'])],
    });
    this.route(
      listener,
      'Identity',
      identity,
      3000,
      '/api/health',
      // CloudFront mode: only requests with the origin header; ALB mode: the listener's default action.
      originVerifyValue ? { priority: 10, conditions: viaCloudFront } : {},
    );

    // ---------- Outputs ----------
    new CfnOutput(this, 'AppUrl', { value: publicUrl, description: 'Open this URL in the browser' });
    new CfnOutput(this, 'GoogleRedirectUri', {
      value: `${publicUrl}/api/auth/google/callback`,
      description: viaAlb
        ? 'Google only accepts https (or localhost) redirect URIs, so Google login does not work with hosting=alb'
        : 'Add to "Authorized redirect URIs" of the Google OAuth client',
    });
    new CfnOutput(this, 'IdentityTableName', { value: identityTable.tableName });
    new CfnOutput(this, 'OrdersTableName', { value: ordersTable.tableName });
    new CfnOutput(this, 'EventBusName', { value: bus.eventBusName, description: 'Subscribe to source "happy-path.sales"' });
    new CfnOutput(this, 'TokenSigningKeyArn', { value: signingKey.keyArn });
    new CfnOutput(this, 'AlbDnsName', {
      value: alb.loadBalancerDnsName,
      description: useTlsToOrigin
        ? `Point ${props.apiOriginDomain} (CNAME/alias) here`
        : viaAlb
          ? 'Public endpoint (HTTP)'
          : 'Origin for /api/*',
    });

    this.addNagSuppressions(viaAlb, useTlsToOrigin);
  }

  // ---------------------------------------------------------------------------------------------------------

  private logGroup(id: string, logGroupName?: string): logs.LogGroup {
    return new logs.LogGroup(this, id, {
      logGroupName,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: this.removalPolicy,
    });
  }

  /** Single-table design: pk/sk + `gsiCount` overloaded GSIs (gsi1pk/gsi1sk, ...), TTL on "ttl", PITR on. */
  private table(id: string, gsiCount: number, stream?: dynamodb.StreamViewType): dynamodb.TableV2 {
    const s = (name: string) => ({ name, type: dynamodb.AttributeType.STRING });
    return new dynamodb.TableV2(this, id, {
      partitionKey: s('pk'),
      sortKey: s('sk'),
      billing: dynamodb.Billing.onDemand(),
      timeToLiveAttribute: 'ttl',
      dynamoStream: stream,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: this.isProd,
      removalPolicy: this.removalPolicy,
      globalSecondaryIndexes: Array.from({ length: gsiCount }, (_, i) => ({
        indexName: `gsi${i + 1}`,
        partitionKey: s(`gsi${i + 1}pk`),
        sortKey: s(`gsi${i + 1}sk`),
      })),
    });
  }

  /**
   * Transactional outbox: the sales service writes EVENT items in the same transaction as the order change.
   * DynamoDB Streams -> EventBridge Pipe (filter: new EVENT items) -> custom event bus (+ 30-day archive for replay).
   * Records that cannot be delivered after retries go to an SQS dead-letter queue.
   */
  private eventPipeline(prefix: string, ordersTable: dynamodb.TableV2): events.EventBus {
    const bus = new events.EventBus(this, 'EventBus', { eventBusName: prefix });
    bus.archive('EventArchive', {
      archiveName: `${prefix}-sales`,
      eventPattern: { source: [EVENT_SOURCE] },
      retention: Duration.days(30),
    });

    const dlq = new sqs.Queue(this, 'OrderEventsDlq', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    const pipeLogs = this.logGroup('OrderEventsPipeLogs');
    const role = new iam.Role(this, 'OrderEventsPipeRole', {
      assumedBy: new iam.ServicePrincipal('pipes.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    });
    ordersTable.grantStreamRead(role);
    bus.grantPutEventsTo(role);
    dlq.grantSendMessages(role);
    pipeLogs.grantWrite(role);

    const attr = (name: string, type: 'S' | 'N' = 'S') =>
      type === 'S' ? `"<$.dynamodb.NewImage.${name}.S>"` : `<$.dynamodb.NewImage.${name}.N>`;
    const detail = [
      'eventId', 'occurredAt', 'orderId', 'orderNumber', 'status', 'previousStatus',
      'customerId', 'ownerId', 'actorId', 'currency',
    ].map((name) => `"${name}": ${attr(name)}`);
    detail.push(`"total": ${attr('total', 'N')}`);

    const pipe = new pipes.CfnPipe(this, 'OrderEventsPipe', {
      name: `${prefix}-order-events`,
      description: 'Outbox: new EVENT items in the orders table -> EventBridge',
      roleArn: role.roleArn,
      source: ordersTable.tableStreamArn!,
      sourceParameters: {
        dynamoDbStreamParameters: {
          startingPosition: 'TRIM_HORIZON',
          batchSize: 10,
          maximumRetryAttempts: 10,
          deadLetterConfig: { arn: dlq.queueArn },
        },
        filterCriteria: {
          filters: [{ pattern: JSON.stringify({ eventName: ['INSERT'], dynamodb: { NewImage: { entity: { S: ['EVENT'] } } } }) }],
        },
      },
      target: bus.eventBusArn,
      targetParameters: {
        eventBridgeEventBusParameters: { source: EVENT_SOURCE, detailType: '$.dynamodb.NewImage.type.S' },
        inputTemplate: `{${detail.join(', ')}}`,
      },
      logConfiguration: { level: 'ERROR', cloudwatchLogsLogDestination: { logGroupArn: pipeLogs.logGroupArn } },
    });
    pipe.node.addDependency(role);
    return bus;
  }

  /** Fargate service: app container + ADOT collector sidecar (OTLP on localhost:4318 -> X-Ray + CloudWatch EMF). */
  private service(
    cluster: ecs.Cluster,
    otelMetricsLogGroup: logs.LogGroup,
    props: PocStackProps,
    spec: ServiceSpec,
  ): ecs.FargateService {
    const taskDefinition = new ecs.FargateTaskDefinition(this, `${spec.id}Task`, {
      cpu: 512,
      memoryLimitMiB: 1024,
      runtimePlatform: {
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
        // X86_64 so images build natively on Windows/x86 CI. Switch to ARM64 (Graviton) for ~20% lower cost.
        cpuArchitecture: ecs.CpuArchitecture.X86_64,
      },
    });

    const app = taskDefinition.addContainer('app', {
      image: ecs.ContainerImage.fromAsset(REPO_ROOT, {
        file: spec.dockerfile,
        platform: ecrAssets.Platform.LINUX_AMD64,
        ignoreMode: IgnoreMode.DOCKER,
      }),
      portMappings: [{ containerPort: spec.port }],
      environment: {
        ...spec.environment,
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
        OTEL_SERVICE_NAME: spec.serviceName,
        OTEL_RESOURCE_ATTRIBUTES: `deployment.environment.name=${props.envName},service.namespace=${props.projectName}`,
        OTEL_TRACES_SAMPLER: 'parentbased_traceidratio',
        OTEL_TRACES_SAMPLER_ARG: this.isProd ? '0.1' : '1.0',
      },
      secrets: spec.secrets,
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: spec.serviceName, logGroup: this.logGroup(`${spec.id}Logs`) }),
      readonlyRootFilesystem: true,
    });

    const collector = taskDefinition.addContainer('otel-collector', {
      image: ecs.ContainerImage.fromRegistry(ADOT_IMAGE),
      essential: false, // if the collector stops, the service keeps serving (telemetry is lost, not traffic)
      memoryReservationMiB: 128,
      environment: { AOT_CONFIG_CONTENT: collectorConfig(this.region, props.projectName, otelMetricsLogGroup.logGroupName) },
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: `${spec.serviceName}-otel`, logGroup: this.logGroup(`${spec.id}OtelLogs`) }),
    });
    app.addContainerDependencies({ container: collector, condition: ecs.ContainerDependencyCondition.START });

    // What the collector needs: write traces to X-Ray and EMF metrics to its log group.
    taskDefinition.addToTaskRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'xray:PutTraceSegments',
          'xray:PutTelemetryRecords',
          'xray:GetSamplingRules',
          'xray:GetSamplingTargets',
          'xray:GetSamplingStatisticSummaries',
        ],
        resources: ['*'], // X-Ray has no resource-level permissions for these actions
      }),
    );
    otelMetricsLogGroup.grantWrite(taskDefinition.taskRole);
    taskDefinition.addToTaskRolePolicy(
      new iam.PolicyStatement({ actions: ['logs:DescribeLogStreams', 'logs:DescribeLogGroups'], resources: [otelMetricsLogGroup.logGroupArn] }),
    );

    const service = new ecs.FargateService(this, `${spec.id}Service`, {
      cluster,
      taskDefinition,
      desiredCount: this.isProd ? 2 : 1,
      minHealthyPercent: 100,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      circuitBreaker: { enable: true, rollback: true },
      enableExecuteCommand: false,
    });
    return service;
  }

  private route(
    listener: elbv2.ApplicationListener,
    id: 'Identity' | 'Sales',
    service: ecs.FargateService,
    port: number,
    healthPath: string,
    rule: { priority?: number; conditions?: elbv2.ListenerCondition[] },
  ): void {
    const targetGroup = listener.addTargets(id, {
      ...rule,
      port,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [service],
      deregistrationDelay: Duration.seconds(30),
      healthCheck: { path: healthPath, healthyHttpCodes: '200', interval: Duration.seconds(30) },
    });
    const scaling = service.autoScaleTaskCount({ minCapacity: this.isProd ? 2 : 1, maxCapacity: this.isProd ? 10 : 3 });
    scaling.scaleOnCpuUtilization('Cpu', { targetUtilizationPercent: 60 });
    scaling.scaleOnRequestCount('Requests', { requestsPerTarget: 1000, targetGroup });
  }

  /** Private S3 bucket (KMS, OAC) for the SPA behind CloudFront, with /api/* routed to the ALB. */
  private createCloudFrontHosting(
    props: PocStackProps,
    alb: elbv2.IApplicationLoadBalancer,
    originVerifyValue: string,
    useTlsToOrigin: boolean,
  ): cloudfront.Distribution {
    const webKey = new kms.Key(this, 'WebBucketKey', { enableKeyRotation: true, removalPolicy: this.removalPolicy });
    const webBucket = new s3.Bucket(this, 'WebBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: webKey,
      enforceSSL: true,
      versioned: true,
      removalPolicy: this.removalPolicy,
      autoDeleteObjects: !this.isProd,
    });

    const spaRewrite = new cloudfront.Function(this, 'SpaRewrite', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      comment: 'Serve index.html for client-side routes (paths without a file extension)',
      code: cloudfront.FunctionCode.fromInline(
        `function handler(event) {
  var req = event.request;
  if (!req.uri.includes('.')) { req.uri = '/index.html'; }
  return req;
}`,
      ),
    });

    const apiOrigin = useTlsToOrigin
      ? new origins.HttpOrigin(props.apiOriginDomain!, {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
          originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
          customHeaders: { [ORIGIN_HEADER]: originVerifyValue },
        })
      : new origins.LoadBalancerV2Origin(alb, {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
          customHeaders: { [ORIGIN_HEADER]: originVerifyValue },
        });

    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: `${props.projectName} ${props.envName}`,
      defaultRootObject: 'index.html',
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(webBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
        functionAssociations: [{ function: spaRewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
      },
      additionalBehaviors: {
        // Both services sit behind the same ALB; the ALB routes /api/sales/* vs the rest.
        '/api/*': {
          origin: apiOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          // Forwards cookies, query strings and headers (except Host) to the API.
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        },
      },
    });

    if (existsSync(WEB_DIST)) {
      new s3deploy.BucketDeployment(this, 'DeployWeb', {
        sources: [s3deploy.Source.asset(WEB_DIST)],
        destinationBucket: webBucket,
        distribution,
        distributionPaths: ['/*'],
        memoryLimit: 512,
      });
    } else {
      Annotations.of(this).addWarningV2(
        'poc:web-dist-missing',
        `apps/web/dist not found: run "pnpm --filter web build" before synth/deploy to upload the frontend.`,
      );
    }
    return distribution;
  }

  /** Documented exceptions for the POC. Revisit each before production (see README "Production hardening"). */
  private addNagSuppressions(viaAlb: boolean, useTlsToOrigin: boolean): void {
    const reasons: Array<{ id: string; reason: string }> = [
      {
        id: 'AwsSolutions-IAM5',
        reason:
          "Wildcards come from CDK grant helpers scoped to this stack's tables, indexes, streams and log streams, " +
          'and from X-Ray write actions, which do not support resource-level permissions.',
      },
      { id: 'AwsSolutions-ELB2', reason: 'POC: ALB access logs not enabled yet.' },
      { id: 'AwsSolutions-ECS2', reason: 'Only non-secret config is passed as environment variables; secrets come from Secrets Manager.' },
      { id: 'AwsSolutions-SQS3', reason: 'This queue IS the dead-letter queue of the order-events pipe.' },
    ];
    if (viaAlb) {
      reasons.push({
        id: 'AwsSolutions-EC23',
        reason: 'Temporary dev-only hosting=alb: the ALB is the public endpoint until the account can use CloudFront.',
      });
    } else {
      reasons.push(
        { id: 'AwsSolutions-SMG4', reason: 'POC: the origin-verify secret is not rotated yet.' },
        { id: 'AwsSolutions-IAM4', reason: 'CDK-managed Lambda helpers (BucketDeployment, auto-delete) use AWSLambdaBasicExecutionRole.' },
        { id: 'AwsSolutions-L1', reason: 'Runtime of CDK-managed custom resource Lambdas is controlled by aws-cdk-lib.' },
        { id: 'AwsSolutions-S1', reason: 'POC: S3 server access logs not enabled yet.' },
        { id: 'AwsSolutions-CFR1', reason: 'No geo restriction required for this POC.' },
        { id: 'AwsSolutions-CFR2', reason: 'POC: AWS WAF web ACL not attached yet.' },
        { id: 'AwsSolutions-CFR3', reason: 'POC: CloudFront access logs not enabled yet.' },
        { id: 'AwsSolutions-CFR4', reason: 'Default *.cloudfront.net certificate; set a custom domain + ACM cert to enforce TLSv1.2_2021.' },
        { id: 'AwsSolutions-EC23', reason: 'ALB is public so CloudFront can reach it; listener only forwards requests carrying the origin-verify secret header.' },
      );
    }
    if (!viaAlb && !useTlsToOrigin) {
      reasons.push({
        id: 'AwsSolutions-CFR5',
        reason: 'POC without a custom domain: CloudFront to ALB is HTTP. Set albCertificateArn + apiOriginDomain to use TLS.',
      });
    }
    for (const ack of reasons) Validations.of(this).acknowledge(ack);
  }
}

/**
 * ADOT collector pipeline (passed as AOT_CONFIG_CONTENT):
 *   OTLP (from the app on localhost) -> batch -> awsxray (traces) + awsemf (metrics -> CloudWatch "HappyPath" namespace).
 * metric_declarations keep CloudWatch dimensions low-cardinality: service, route, status code, order action.
 */
function collectorConfig(region: string, projectName: string, metricsLogGroup: string): string {
  return `
extensions:
  health_check:
receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 127.0.0.1:4317
      http:
        endpoint: 127.0.0.1:4318
processors:
  batch/traces:
    timeout: 1s
    send_batch_size: 50
  batch/metrics:
    timeout: 60s
exporters:
  awsxray:
    region: ${region}
  awsemf:
    region: ${region}
    namespace: ${toPascal(projectName)}
    log_group_name: ${metricsLogGroup}
    resource_to_telemetry_conversion:
      enabled: true
    dimension_rollup_option: NoDimensionRollup
    metric_declarations:
      - dimensions: [[service.name], [service.name, http.route], [service.name, http.route, http.response.status_code]]
        metric_name_selectors: ["^http\\\\.server\\\\..*"]
      - dimensions: [[service.name], [service.name, currency], [service.name, action]]
        metric_name_selectors: ["^sales\\\\..*"]
service:
  extensions: [health_check]
  pipelines:
    traces:
      receivers: [otlp]
      processors: [batch/traces]
      exporters: [awsxray]
    metrics:
      receivers: [otlp]
      processors: [batch/metrics]
      exporters: [awsemf]
`.trimStart();
}

function toPascal(value: string): string {
  return value.replace(/(^|[-_\s]+)(\w)/g, (_m, _sep, c: string) => c.toUpperCase());
}
