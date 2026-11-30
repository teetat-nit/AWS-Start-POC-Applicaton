import { Body, Controller, Get, HttpCode, HttpStatus, Inject, Post, Req, Res, UseGuards } from '@nestjs/common';
import { CurrentPrincipal, Public, REFRESH_TOKEN_COOKIE, type Principal } from '@happy-path/platform';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import type { JWK } from 'jose';
import { InvalidSessionError } from '../common/errors';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import type { User } from '../users/user.entity';
import { clearSessionCookies, readCookie, setSessionCookies } from './auth-cookie';
import { AuthService, type IssuedSession, type Me } from './auth.service';
import { LoginDto, RegisterDto } from './dto/auth.dto';
import { GoogleAuthGuard, GoogleUser } from './guards';
import { TokenSigner } from './token-signer';

/** Strict limit on credential endpoints to slow down password guessing. */
const CREDENTIAL_LIMIT = { default: { limit: 10, ttl: 60_000 } };
const REFRESH_LIMIT = { default: { limit: 30, ttl: 60_000 } };

type SessionResponse = Omit<IssuedSession, 'accessToken' | 'refreshToken'>;

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    @Inject(TokenSigner) private readonly signer: TokenSigner,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Tells the UI which sign-in options to show. */
  @Public()
  @Get('providers')
  providers(): { local: true; google: boolean } {
    return { local: true, google: this.config.google.enabled };
  }

  /** Public half of the token-signing key, for services that verify tokens with a JWKS URL. */
  @Public()
  @SkipThrottle()
  @Get('jwks.json')
  jwks(): Promise<{ keys: JWK[] }> {
    return this.signer.jwks();
  }

  @Public()
  @Throttle(CREDENTIAL_LIMIT)
  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  async register(@Body() dto: RegisterDto, @Res({ passthrough: true }) res: Response): Promise<SessionResponse> {
    return this.begin(res, await this.auth.register(dto));
  }

  @Public()
  @Throttle(CREDENTIAL_LIMIT)
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(@Body() dto: LoginDto, @Res({ passthrough: true }) res: Response): Promise<SessionResponse> {
    return this.begin(res, await this.auth.login(dto));
  }

  /** Rotates the refresh token and issues a new access token. Called by the SPA when it gets a 401. */
  @Public()
  @Throttle(REFRESH_LIMIT)
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<SessionResponse> {
    try {
      const session = await this.auth.refresh(readCookie(req, REFRESH_TOKEN_COOKIE));
      setSessionCookies(res, this.config, session);
      return { user: session.user, permissions: session.permissions };
    } catch (err) {
      if (err instanceof InvalidSessionError) clearSessionCookies(res, this.config);
      throw err;
    }
  }

  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.logout(readCookie(req, REFRESH_TOKEN_COOKIE));
    clearSessionCookies(res, this.config);
  }

  @Get('me')
  me(@CurrentPrincipal() principal: Principal): Promise<Me> {
    return this.auth.me(principal);
  }

  /** Redirects the browser to Google's consent screen. */
  @Public()
  @Get('google')
  @UseGuards(GoogleAuthGuard)
  google(): void {
    // Handled by GoogleAuthGuard (passport redirect).
  }

  /** Google redirects back here. Sets the session cookies and returns to the SPA. */
  @Public()
  @Get('google/callback')
  @UseGuards(GoogleAuthGuard)
  async googleCallback(@GoogleUser() user: User | undefined, @Res() res: Response): Promise<void> {
    if (!user) {
      res.redirect(`${this.config.publicUrl}/login?error=google`);
      return;
    }
    await this.begin(res, user);
    res.redirect(`${this.config.publicUrl}/`);
  }

  private async begin(res: Response, user: User): Promise<SessionResponse> {
    const session = await this.auth.startSession(user);
    setSessionCookies(res, this.config, session);
    return { user: session.user, permissions: session.permissions };
  }
}
