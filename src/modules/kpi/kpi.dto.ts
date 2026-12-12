import { Transform, Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
export class KpiQueryDto {
  @ApiPropertyOptional({ enum: ['today', '7d', '30d', 'month', 'custom'] })
  @IsOptional()
  @IsIn(['today', '7d', '30d', 'month', 'custom'])
  preset?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() from?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() to?: string;
}
export class FxImportDto {
  @ApiProperty() @Matches(/^[A-Z]{3}$/) currency!: string;
  @ApiProperty() @IsString() date!: string;
  @ApiProperty() @Matches(/^\d{1,12}(\.\d{1,10})?$/) ngnPerUnit!: string;
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(200) sourceReference!: string;
}
export class CostRowDto {
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(200) sourceReference!: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() userId?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() taskId?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() usageEventId?: string;
  @ApiProperty() @Matches(/^\d{1,12}(\.\d{1,10})?$/) amount!: string;
  @ApiProperty() @Matches(/^[A-Z]{3}$/) currency!: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() fxRateId?: string;
  @ApiProperty() @IsDateString() occurredAt!: string;
}
export class CostImportDto {
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(200) sourceReference!: string;
  @ApiProperty({ enum: ['AI', 'OPERATING'] }) @IsIn(['AI', 'OPERATING']) category!:
    'AI' | 'OPERATING';
  @ApiProperty() @IsDateString() coverageFrom!: string;
  @ApiProperty() @IsDateString() coverageTo!: string;
  @ApiProperty()
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key])
  @IsBoolean()
  complete!: boolean;
  @ApiProperty({ type: [CostRowDto] })
  @IsArray()
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => CostRowDto)
  rows!: CostRowDto[];
}
export class KpiExclusionDto {
  @ApiProperty()
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key])
  @IsBoolean()
  isTestAccount!: boolean;
}

export class KpiMetricResponseDto {
  @ApiProperty() label!: string;
  @ApiProperty({ oneOf: [{ type: 'number' }, { type: 'string' }], nullable: true }) value!:
    string | number | null;
  @ApiProperty({ enum: ['count', 'NGN', 'percent'] }) unit!: string;
  @ApiProperty({ enum: ['available', 'unavailable'] }) availability!: string;
  @ApiProperty({ nullable: true, type: String }) reason!: string | null;
}
export class KpiReportResponseDto {
  @ApiProperty({
    type: 'object',
    properties: {
      preset: { type: 'string' },
      from: { type: 'string', format: 'date-time' },
      to: { type: 'string', format: 'date-time' },
      timezone: { type: 'string' },
      snapshotAt: { type: 'string', format: 'date-time' },
    },
  })
  range!: object;
  @ApiProperty() generatedAt!: string;
  @ApiProperty({ type: 'object', additionalProperties: true }) coverage!: object;
  @ApiProperty({
    type: 'object',
    properties: { showAiUsage: { type: 'boolean' }, showFinancialEfficiency: { type: 'boolean' } },
  })
  visibility!: object;
  @ApiProperty({
    type: 'object',
    additionalProperties: { $ref: '#/components/schemas/KpiMetricResponseDto' },
  })
  metrics!: Record<string, KpiMetricResponseDto>;
  @ApiProperty({
    type: 'array',
    items: {
      type: 'object',
      properties: {
        label: { type: 'string' },
        transactions: { type: 'number' },
        volume: { type: 'string' },
      },
    },
  })
  series!: object[];
  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' } }) definitions!: object;
}
