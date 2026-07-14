import { Body, Controller, Delete, Get, Param, Post, Put } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IntegrationType } from '@prisma/client';
import { IntegrationService } from './integration.service';
import { SaveApiKeyDto } from './dto/save-api-key.dto';
import { SetAiProviderDto } from './dto/set-ai-provider.dto';

@ApiTags('integrations')
@Controller('api/integrations')
export class IntegrationController {
  constructor(private readonly integrationService: IntegrationService) {}

  @Get('status/ai')
  @ApiOperation({ summary: 'AI provider key status (OpenAI / Gemini)' })
  getAiStatus() {
    return this.integrationService.getAiStatus();
  }

  @Post('keys')
  @ApiOperation({ summary: 'Save API key for a provider' })
  saveApiKey(@Body() body: SaveApiKeyDto) {
    return this.integrationService.upsertApiKey(body.type, body.apiKey);
  }

  @Post('ai-provider')
  @ApiOperation({ summary: 'Set default AI provider (openai | gemini)' })
  setAiProvider(@Body() body: SetAiProviderDto) {
    return this.integrationService.setDefaultAiProvider(body.provider);
  }

  @Get()
  @ApiOperation({ summary: 'List integrations' })
  findAll() {
    return this.integrationService.findAll();
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.integrationService.findOne(id);
  }

  @Post()
  create(
    @Body()
    body: { name: string; type: IntegrationType; config: Record<string, unknown> },
  ) {
    return this.integrationService.create(body);
  }

  @Put(':id')
  update(
    @Param('id') id: string,
    @Body() body: { name?: string; config?: Record<string, unknown>; active?: boolean },
  ) {
    return this.integrationService.update(id, body);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.integrationService.remove(id);
  }
}
