import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule, ObserveInstrument } from './app.module.js';
import {
  shutdownLangfuseTracing,
  startLangfuseTracing,
} from './observability/langfuse.js';

startLangfuseTracing();

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    instrument: ObserveInstrument,
  });

  // 前端独立端口（如 localhost:5173）跨域访问；origin: true 反射请求 Origin
  app.enableCors({
    origin: true,
    credentials: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  app.enableShutdownHooks();
  await app.listen(process.env.PORT ?? 3000);
}
await bootstrap();
process.once('beforeExit', () => {
  void shutdownLangfuseTracing();
});
