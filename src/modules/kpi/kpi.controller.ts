import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import {
  ApiExtraModels,
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ApiErrorResponse } from '../../common/errors/api-error-response.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import type { AuthPrincipal } from '../auth/principal/auth-principal.js';
import {
  CostImportDto,
  FxImportDto,
  KpiExclusionDto,
  KpiQueryDto,
  KpiReportResponseDto,
  KpiMetricResponseDto,
} from './kpi.dto.js';
import { KpiService } from './kpi.service.js';

@ApiExtraModels(KpiMetricResponseDto)
@ApiTags('admin-kpis')
@ApiBearerAuth('access-token')
@Roles('ADMIN', 'SUPER_ADMIN')
@Controller('admin/kpis')
export class KpiController {
  constructor(private readonly kpis: KpiService) {}
  @Get()
  @ApiOperation({ summary: 'KPI report with Lagos boundaries, coverage and snapshot semantics' })
  @ApiOkResponse({ type: KpiReportResponseDto })
  @ApiErrorResponse()
  report(@Query() query: KpiQueryDto) {
    return this.kpis.report(query);
  }
  @Post('fx-imports')
  @ApiOperation({ summary: 'Import a verified immutable historical FX rate' })
  @ApiOkResponse({ schema: { type: 'object' } })
  @ApiErrorResponse()
  fx(@CurrentUser() actor: AuthPrincipal, @Body() body: FxImportDto) {
    return this.kpis.importFx(actor.userId, body);
  }
  @Post('cost-imports')
  @ApiOperation({ summary: 'Import verified attributable costs and coverage attestation' })
  @ApiOkResponse({ schema: { type: 'object' } })
  @ApiErrorResponse()
  costs(@CurrentUser() actor: AuthPrincipal, @Body() body: CostImportDto) {
    return this.kpis.importCosts(actor.userId, body);
  }
  @Patch('users/:id/exclusion')
  @ApiOperation({ summary: 'Exclude or include an internal/test account in analytics' })
  @ApiOkResponse({ schema: { type: 'object' } })
  @ApiErrorResponse()
  exclusion(
    @CurrentUser() actor: AuthPrincipal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: KpiExclusionDto,
  ) {
    return this.kpis.exclusion(actor.userId, id, body.isTestAccount);
  }
}
