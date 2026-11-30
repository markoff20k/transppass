import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service';
import { DowntimeService } from './downtime.service';
import { NotificationsService } from './notifications.service';
import { MailService } from './mail.service';
import { PushService } from './push.service';

@Global()
@Module({
  providers: [AuditService, DowntimeService, NotificationsService, MailService, PushService],
  exports: [AuditService, DowntimeService, NotificationsService, MailService, PushService],
})
export class CommonModule {}
