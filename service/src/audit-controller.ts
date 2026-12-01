import {
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import { RequirePermission, type SessionRequest } from "@sc/nest-common";
import { AuditService } from "./audit-service";

@Controller()
export class AuditController {
  constructor(@Inject(AuditService) private readonly audit: AuditService) {}

  @Get("audit-entries")
  @RequirePermission("audit-entries:read")
  entries(
    @Req() { user }: SessionRequest,
    @Query() query: Record<string, unknown>,
  ) {
    return this.audit.listEntries(user, query);
  }

  @Get("audit/verify")
  @RequirePermission("audit-entries:verify")
  verify() {
    return this.audit.verify();
  }

  @Get("audit/overview")
  overview(@Req() { user }: SessionRequest) {
    return this.audit.overview(user);
  }

  @Get("audit/anchors")
  @RequirePermission("anchors:read")
  anchors(@Query() query: Record<string, unknown>) {
    return this.audit.listAnchors(query);
  }

  @Post("audit/anchors")
  @RequirePermission("anchors:write")
  anchor() {
    return this.audit.createAnchor();
  }

  @Get("notifications")
  notifications(
    @Req() { user }: SessionRequest,
    @Query() query: Record<string, unknown>,
  ) {
    return this.audit.listNotifications(user, query);
  }

  @Patch("notifications/:id/read")
  read(@Req() { user }: SessionRequest, @Param("id") id: string) {
    return this.audit.readNotification(user, id);
  }

  @Get("dlq")
  @RequirePermission("dlq:manage")
  deadLetters(@Query() query: Record<string, unknown>) {
    return this.audit.listDeadLetters(query);
  }

  @Post("dlq/:id/replay")
  @HttpCode(200)
  @RequirePermission("dlq:manage")
  replay(@Param("id") id: string) {
    return this.audit.replayDeadLetter(id);
  }
}
