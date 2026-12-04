import { Module } from '@nestjs/common';
import { EnqueueBreaker } from '../queue/enqueue-breaker';
import { QueueModule } from '../queue/queue.module';
import { SessionsModule } from '../sessions/sessions.module';
import { ErrorEventsController } from './error-events.controller';
import { ErrorEventsService } from './error-events.service';

/**
 * 异常事件接收与查询。
 *
 * 不再 imports MongooseModule.forFeature：数据访问走 PrismaService，
 * 它由标了 @Global 的 PrismaModule 提供，业务模块不必显式声明。
 *
 * W3 起 imports QueueModule：ingest 写库成功后要往归并队列投一条 job。
 * 注意这里只用到"投递"能力（Queue），消费在 worker.ts 那套进程里
 * —— 见 grouping.module.ts 的警告。
 *
 * M5 起 imports SessionsModule：入库成功后顺手 upsert 会话行
 * （错误率的分子靠它）。会话写失败不影响事件入库，见 SessionsService 的注释。
 */
@Module({
  imports: [QueueModule, SessionsModule],
  controllers: [ErrorEventsController],
  providers: [ErrorEventsService, EnqueueBreaker],
  exports: [ErrorEventsService],
})
export class ErrorEventsModule {}
