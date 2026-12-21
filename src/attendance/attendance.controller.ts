import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ClerkAuthGuard } from '../auth/guards/auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import {
  CurrentUser,
  CurrentUserPayload,
} from '../auth/decorators/current-user.decorator';
import { AttendanceService } from './attendance.service';
import {
  StartAttendanceDto,
  FinishAttendanceDto,
  ApproveAttendanceDto,
} from './attendance.dto';

@Controller('attendance')
@UseGuards(ClerkAuthGuard, RolesGuard)
export class AttendanceController {
  constructor(private readonly service: AttendanceService) {}

  @Get('me') me(@CurrentUser() user: CurrentUserPayload) {
    return this.service.me(user);
  }
  @Post('challenges') start(
    @CurrentUser() user: CurrentUserPayload,
    @Body() dto: StartAttendanceDto,
  ) {
    return this.service.start(user, dto);
  }
  @Post('complete') complete(
    @CurrentUser() user: CurrentUserPayload,
    @Body() dto: FinishAttendanceDto,
  ) {
    return this.service.complete(user, dto.challengeId);
  }
  @Delete('me/face') removeSelf(@CurrentUser() user: CurrentUserPayload) {
    return this.service.revoke(user, user.id);
  }

  @Get('team') @Roles('ADMIN') team() {
    return this.service.team();
  }
  @Post('cleanup') @Roles('ADMIN') cleanup() {
    return this.service.cleanup();
  }
  @Post('profiles/:userId/approve') @Roles('ADMIN') approve(
    @CurrentUser() user: CurrentUserPayload,
    @Param('userId') userId: string,
    @Body() dto: ApproveAttendanceDto,
  ) {
    return this.service.approve(user, userId, dto.identityChecked);
  }
  @Delete('profiles/:userId') @Roles('ADMIN') revoke(
    @CurrentUser() user: CurrentUserPayload,
    @Param('userId') userId: string,
  ) {
    return this.service.revoke(user, userId);
  }
}
