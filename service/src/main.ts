import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import {
  BaseController,
  BaseService,
  bootstrapService,
  HealthController,
  JwtAuthGuard,
  PermissionsController,
  Repository,
  RolesGuard,
} from "@sc/nest-common";

import { AuditController } from "./audit-controller";
import { AuditService } from "./audit-service";

@Module({
  controllers: [
    HealthController,
    BaseController,
    PermissionsController,
    AuditController,
  ],
  providers: [
    Repository,
    BaseService,
    AuditService,
    // Order matters: the token sets req.user, then roles and permissions are checked.
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
  ],
})
class ServiceModule {}

void bootstrapService({
  module: ServiceModule,
  name: "audit",
  port: 3008,
  beforeListen: (app) => app.get(AuditService).start(),
});
