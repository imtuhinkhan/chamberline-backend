import { Controller, Get, Param } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../common/auth/decorators';
import { PublicService } from './public.service';

@ApiTags('public')
@Public()
@Throttle({ default: { limit: 30, ttl: 60_000 } })
@Controller('public')
export class PublicController {
  constructor(private readonly pub: PublicService) {}

  @Get('p/:token')
  patient(@Param('token') token: string) {
    return this.pub.patientView(token.slice(0, 64));
  }

  @Get('display/:code')
  display(@Param('code') code: string) {
    return this.pub.display(code.slice(0, 12));
  }
}
