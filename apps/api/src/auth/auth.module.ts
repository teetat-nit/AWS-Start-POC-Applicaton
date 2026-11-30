import { Logger, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { PassportModule } from '@nestjs/passport';
import { AccessTokenGuard, JwtTokenVerifier, TokenVerifier } from '@happy-path/platform';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { IamModule } from '../iam/iam.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { GoogleStrategy } from './google.strategy';
import { GoogleAuthGuard } from './guards';
import { KmsTokenSigner, LocalTokenSigner, TokenSigner } from './token-signer';

@Module({
  imports: [IamModule, PassportModule.register({ session: false })],
  controllers: [AuthController],
  providers: [
    AuthService,
    GoogleAuthGuard,
    {
      provide: TokenSigner,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): TokenSigner => {
        if (config.auth.kmsKeyId) return new KmsTokenSigner(config.auth.kmsKeyId, config.db.region);
        new Logger('AuthModule').warn('Signing tokens with an ephemeral local key (development only)');
        return new LocalTokenSigner();
      },
    },
    {
      // This service verifies its own tokens with the signer's public key, like every other service.
      provide: TokenVerifier,
      inject: [TokenSigner],
      useFactory: (signer: TokenSigner) => JwtTokenVerifier.fromPublicKeyPem(() => signer.publicKeyPem()),
    },
    // Deny by default: every route needs a valid token unless marked @Public().
    { provide: APP_GUARD, useClass: AccessTokenGuard },
    {
      // Registering a PassportStrategy instance is what makes it available to passport,
      // so only create it when Google credentials are configured.
      provide: GoogleStrategy,
      inject: [APP_CONFIG, AuthService],
      useFactory: (config: AppConfig, auth: AuthService) =>
        config.google.enabled ? new GoogleStrategy(config, auth) : null,
    },
  ],
})
export class AuthModule {}
