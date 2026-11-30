import { App, Validations } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { PocStack } from '../lib/poc-stack';

const props = {
  env: { account: '111111111111', region: 'ap-southeast-2' },
  projectName: 'happy-path',
  envName: 'dev',
};

type Container = { Name: string; Environment?: Array<{ Name: string; Value: unknown }>; Essential?: boolean; Image?: unknown };

function containers(template: Template): Container[] {
  return Object.values(template.findResources('AWS::ECS::TaskDefinition')).flatMap(
    (r) => (r as { Properties: { ContainerDefinitions: Container[] } }).Properties.ContainerDefinitions,
  );
}

function env(container: Container, name: string): unknown {
  return container.Environment?.find((e) => e.Name === name)?.Value;
}

function policiesOf(template: Template, roleLogicalIdPrefix: string): string {
  const policies = Object.values(template.findResources('AWS::IAM::Policy')).filter((p) =>
    JSON.stringify((p as { Properties: { Roles: unknown } }).Properties.Roles).includes(roleLogicalIdPrefix),
  );
  return JSON.stringify(policies);
}

describe('PocStack', () => {
  const template = Template.fromStack(new PocStack(new App(), 'test', props));

  it('passes cdk-nag AwsSolutions checks (synth fails on unacknowledged errors)', () => {
    const app = new App();
    Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
    new PocStack(app, 'nag', props);
    expect(() => app.synth()).not.toThrow();
  });

  it('gives each service its own on-demand table with pk/sk, GSIs, TTL and point-in-time recovery', () => {
    const tables = Object.values(template.findResources('AWS::DynamoDB::GlobalTable')) as Array<{
      Properties: { GlobalSecondaryIndexes: unknown[]; StreamSpecification?: unknown };
    }>;
    expect(tables).toHaveLength(2);
    expect(tables.map((t) => t.Properties.GlobalSecondaryIndexes.length).sort()).toEqual([1, 3]);
    template.allResourcesProperties('AWS::DynamoDB::GlobalTable', {
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      BillingMode: 'PAY_PER_REQUEST',
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      Replicas: Match.arrayWith([Match.objectLike({ PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true } })]),
    });
  });

  it('signs tokens with an asymmetric KMS key that only the identity service can use for signing', () => {
    template.hasResourceProperties('AWS::KMS::Key', { KeySpec: 'ECC_NIST_P256', KeyUsage: 'SIGN_VERIFY' });
    expect(policiesOf(template, 'IdentityTaskTaskRole')).toContain('kms:Sign');
    const sales = policiesOf(template, 'SalesTaskTaskRole');
    expect(sales).toContain('kms:GetPublicKey');
    expect(sales).not.toContain('kms:Sign');
  });

  it('runs two Fargate services, each with an ADOT collector sidecar exporting to X-Ray and CloudWatch', () => {
    template.resourceCountIs('AWS::ECS::Service', 2);
    const all = containers(template);
    const collectors = all.filter((c) => c.Name === 'otel-collector');
    expect(collectors).toHaveLength(2);
    for (const c of collectors) {
      expect(JSON.stringify(c.Image)).toContain('aws-otel-collector:v');
      expect(JSON.stringify(env(c, 'AOT_CONFIG_CONTENT'))).toMatch(/awsxray[\s\S]*awsemf/);
      expect(c.Essential).toBe(false);
    }
    const apps = all.filter((c) => c.Name === 'app');
    expect(apps.map((c) => env(c, 'OTEL_SERVICE_NAME')).sort()).toEqual(['identity', 'sales']);
    expect(apps.every((c) => env(c, 'OTEL_EXPORTER_OTLP_ENDPOINT') === 'http://localhost:4318')).toBe(true);
    expect(policiesOf(template, 'SalesTaskTaskRole')).toContain('xray:PutTraceSegments');
  });

  it('routes /api/sales/* to the sales service, only for requests that came through CloudFront', () => {
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      DefaultActions: [Match.objectLike({ Type: 'fixed-response', FixedResponseConfig: Match.objectLike({ StatusCode: '403' }) })],
    });
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::ListenerRule', {
      Priority: 5,
      Conditions: Match.arrayWith([
        Match.objectLike({ Field: 'http-header', HttpHeaderConfig: Match.objectLike({ HttpHeaderName: 'X-Origin-Verify' }) }),
        Match.objectLike({ Field: 'path-pattern', PathPatternConfig: { Values: ['/api/sales/*'] } }),
      ]),
    });
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
      HealthCheckPath: '/api/sales/health',
    });
  });

  it('publishes order events through a DynamoDB stream -> EventBridge pipe (outbox), with a DLQ and an archive', () => {
    template.hasResourceProperties('AWS::Pipes::Pipe', {
      SourceParameters: Match.objectLike({
        DynamoDBStreamParameters: Match.objectLike({ DeadLetterConfig: Match.objectLike({ Arn: Match.anyValue() }) }),
        FilterCriteria: { Filters: [{ Pattern: Match.stringLikeRegexp('"EVENT"') }] },
      }),
      TargetParameters: Match.objectLike({
        EventBridgeEventBusParameters: { Source: 'happy-path.sales', DetailType: '$.dynamodb.NewImage.type.S' },
      }),
    });
    template.resourceCountIs('AWS::Events::Archive', 1);
    template.hasResourceProperties('AWS::SQS::Queue', { SqsManagedSseEnabled: true });
  });

  it('keeps the web bucket private and encrypted', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: Match.objectLike({
        ServerSideEncryptionConfiguration: [
          Match.objectLike({ ServerSideEncryptionByDefault: Match.objectLike({ SSEAlgorithm: 'aws:kms' }) }),
        ],
      }),
    });
  });

  it('keeps secrets out of plain environment variables', () => {
    for (const c of containers(template)) {
      for (const e of c.Environment ?? []) expect(e.Name).not.toMatch(/SECRET|PASSWORD|PRIVATE/);
    }
  });
});

describe('PocStack with hosting=alb (temporary dev-only mode)', () => {
  const albProps = { ...props, hosting: 'alb' as const };
  const template = Template.fromStack(new PocStack(new App(), 'alb', albProps));

  it('passes cdk-nag AwsSolutions checks', () => {
    const app = new App();
    Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
    new PocStack(app, 'nag-alb', albProps);
    expect(() => app.synth()).not.toThrow();
  });

  it('creates no CloudFront, S3 or origin-verify secret', () => {
    template.resourceCountIs('AWS::CloudFront::Distribution', 0);
    template.resourceCountIs('AWS::S3::Bucket', 0);
    template.resourceCountIs('AWS::SecretsManager::Secret', 0);
  });

  it('forwards to identity by default and /api/sales/* to sales; identity serves the SPA over http', () => {
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 80,
      DefaultActions: [Match.objectLike({ Type: 'forward' })],
    });
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::ListenerRule', {
      Conditions: [Match.objectLike({ Field: 'path-pattern', PathPatternConfig: { Values: ['/api/sales/*'] } })],
    });
    const identity = containers(template).find((c) => c.Name === 'app' && env(c, 'OTEL_SERVICE_NAME') === 'identity')!;
    expect(env(identity, 'SERVE_WEB_DIR')).toBe('/repo/apps/web/dist');
    expect(JSON.stringify(env(identity, 'APP_PUBLIC_URL'))).toContain('http://');
  });

  it('is refused outside dev', () => {
    expect(() => new PocStack(new App(), 'uat', { ...albProps, envName: 'uat' })).toThrow(/only allowed for env=dev/);
  });
});
