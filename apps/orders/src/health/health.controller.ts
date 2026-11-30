import { Controller, Get } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '@happy-path/platform';

@Public()
@SkipThrottle()
@Controller('health')
export class HealthController {
  /** Used by the ALB target group health check (/api/sales/health). */
  @Get()
  check(): { status: 'ok' } {
    return { status: 'ok' };
  }
}
