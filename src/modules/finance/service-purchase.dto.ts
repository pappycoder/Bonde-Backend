import { ApiProperty } from '@nestjs/swagger';
import { IsDateString, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import { serviceIdPattern } from './service-provider.client.js';
export class ServiceVerifyDto {
  @IsOptional() @IsString() @MaxLength(100) variationCode?: string;
  @Matches(serviceIdPattern) serviceId!: string;
  @Matches(/^\+?[A-Za-z0-9][A-Za-z0-9._/-]{2,49}$/) beneficiary!: string;
}
export class ServiceQuoteDto {
  @IsOptional() @Matches(/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/) amount?: string;
  @Matches(serviceIdPattern) serviceId!: string;
  @IsString() @MaxLength(100) variationCode!: string;
  @Matches(/^\+?[A-Za-z0-9][A-Za-z0-9._/-]{2,49}$/) beneficiary!: string;
  @Matches(/^(?:0[789]\d{9}|234[789]\d{9}|\+234[789]\d{9})$/) phone!: string;
}
export class ServiceProofDto {
  @IsUUID('4') quoteId!: string;
  @Matches(/^\d{4}$/) passcode!: string;
}
export class ServiceExecuteDto {
  @IsUUID('4') quoteId!: string;
  @IsString() @MaxLength(100) proof!: string;
  @Matches(/^[a-zA-Z0-9_-]{16,100}$/) requestKey!: string;
}
export class ServiceReminderDto {
  @IsDateString() dueAt!: string;
}

export class ServiceQuoteViewDto {
  id!: string;
  serviceId!: string;
  variationCode!: string;
  name!: string;
  beneficiary!: string;
  beneficiaryName!: string | null;
  phone!: string;
  amount!: string;
  fee!: string;
  providerFee!: string;
  total!: string;
  currency!: string;
  expiresAt!: Date;
  autoRenew!: boolean;
}
export class ServiceOrderViewDto {
  id!: string;
  status!: string;
  @ApiProperty({ type: () => ServiceQuoteViewDto }) quote!: ServiceQuoteViewDto;
  providerTransactionId!: string | null;
  rechargeToken!: string | null;
  confirmedAt!: Date | null;
  createdAt!: Date;
}
