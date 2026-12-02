import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from './config/configuration.js';
import { createApp } from './bootstrap.js';

async function bootstrap() {
  const app = await createApp();
  const config = app.get(ConfigService<AppConfig, true>);
  await app.listen(config.get('port'));
  new Logger('Bootstrap').log(
    `Bonde API running on port ${config.get('port')} [${config.get('nodeEnv')}]`,
  );
}
void bootstrap();
