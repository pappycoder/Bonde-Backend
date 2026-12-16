import { ApiProperty } from '@nestjs/swagger';
import { Type, Transform } from 'class-transformer';
import {
  IsIn,
  IsBoolean,
  IsInt,
  Min,
  IsUUID,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

import { cardBrands, type CardBrand } from './card-programmes.js';

export const commandKinds = [
  'ISSUE',
  'RETIRE',
  'MERCHANT_ENROLL',
  'MERCHANT_BIND',
  'THRESHOLDS',
  'FUNDING_LIMIT',
  'ALLOCATE',
  'RETURN',
  'WITHDRAW',
  'PAUSE',
  'RESUME',
  'CANCEL',
  'RULES',
  'APPROVE',
  'DECLINE',
] as const;
export class FinanceCommandDto {
  @IsOptional() @Matches(/^\d{1,12}(\.\d{1,2})?$/) fundingLimit?: string;
  @IsOptional() @IsIn(cardBrands) brand?: CardBrand;
  @IsOptional() @IsIn(['FIRST_TIME', 'LARGE_AMOUNT']) thresholdType?: 'FIRST_TIME' | 'LARGE_AMOUNT';
  @IsOptional() @Matches(/^\d{1,12}(\.\d{1,2})?$/) thresholdValue?: string;
  @IsOptional() @IsBoolean() thresholdActive?: boolean;
  @IsOptional() @IsInt() @Min(1) rulesVersion?: number;
  @IsOptional() @IsString() @MaxLength(100) merchantLabel?: string;
  @IsOptional() @IsUUID('4') enrollmentId?: string;
  @IsOptional() @IsUUID('4') candidateId?: string;

  @IsIn(commandKinds) kind!: (typeof commandKinds)[number];
  @IsIn(['NGN', 'USD']) currency!: 'NGN' | 'USD';
  @Matches(/^\d{1,12}(\.\d{1,2})?$/) amount!: string;
  @Matches(/^\d{1,12}(\.\d{1,2})?$/) fee!: string;
  @IsOptional() @IsString() @MaxLength(100) cardId?: string;
  @IsOptional() @IsString() @MaxLength(100) authorizationId?: string;
  @IsOptional() @IsString() @MaxLength(25) nickname?: string;
  @IsOptional() @IsString() @MaxLength(10) bankCode?: string;
  @IsOptional() @Matches(/^\d{10}$/) accountNumber?: string;
  @IsOptional() @IsString() @MaxLength(255) accountName?: string;
  @IsOptional() @IsIn(['lost', 'stolen']) cancellationReason?: 'lost' | 'stolen';
  @IsOptional() @IsObject() rules?: Record<string, unknown>;
}
export class FinanceProofDto {
  @ApiProperty({ type: () => FinanceCommandDto })
  @ValidateNested()
  @Type(() => FinanceCommandDto)
  command!: FinanceCommandDto;
  @Matches(/^\d{4}$/) passcode!: string;
}
export class FinanceExecuteDto {
  @ApiProperty({ type: () => FinanceCommandDto })
  @ValidateNested()
  @Type(() => FinanceCommandDto)
  command!: FinanceCommandDto;
  @IsString() @MaxLength(100) proof!: string;
}
export class FinanceIdentityDto {
  @IsString() @MaxLength(100) firstName!: string;
  @IsString() @MaxLength(100) lastName!: string;
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'Use YYYY-MM-DD for your date of birth, for example 1990-01-31.',
  })
  dob!: string;
  @IsIn(['BVN', 'NIN']) identityType!: 'BVN' | 'NIN';
  @Matches(/^\d{11}$/, {
    message: 'Your identity number must contain exactly 11 digits (BVN or NIN).',
  })
  identityNumber!: string;
  @IsString() @MaxLength(200) line1!: string;
  @IsString() @MaxLength(100) city!: string;
  @IsString() @MaxLength(100) state!: string;
  @IsString() @MaxLength(20) postalCode!: string;
}
export class FlutterwaveBankSetupDto extends FinanceIdentityDto {
  @IsIn(['BVN']) declare identityType: 'BVN';
  @IsOptional() @Matches(/^\d{10}$/) accountNumber?: string;
  @IsOptional() @Matches(/^\d{3,10}$/) bankCode?: string;
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key])
  @IsIn([true])
  consent!: boolean;
}
export class FinanceWalletViewDto {
  id!: string;
  currency!: string;
  balance!: string;
  allocated!: string;
  held!: string;
  isActive!: boolean;
  live!: boolean;
}
export class FinanceOperationViewDto {
  id!: string;
  kind!: string;
  status!: string;
  currency!: string;
  amount!: string;
  fee!: string;
  cardId!: string | null;
  createdAt!: Date;
}
export class FinanceProofViewDto {
  proof!: string;
  expiresAt!: Date;
}
export class FinanceDisplayViewDto {
  cardId!: string;
  token!: string;
}

export class CardFundingLimitViewDto {
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'NGN balance ceiling for each card; null means no user-set ceiling',
  })
  limit!: string | null;
  currency!: string;
}
