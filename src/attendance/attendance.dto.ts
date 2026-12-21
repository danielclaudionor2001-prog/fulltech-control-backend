import { Equals, IsEnum, IsUUID } from 'class-validator';
import { AttendancePunchKind, AttendancePurpose } from '../generated/prisma';

export class StartAttendanceDto {
  @IsEnum(AttendancePurpose)
  purpose!: AttendancePurpose;

  @IsEnum(AttendancePunchKind)
  kind!: AttendancePunchKind;

  @Equals(true)
  acknowledged!: true;
}

export class FinishAttendanceDto {
  @IsUUID()
  challengeId!: string;
}

export class ApproveAttendanceDto {
  @Equals(true)
  identityChecked!: true;
}
