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
  Res,
} from "@nestjs/common";
import {
  attachmentHeader,
  RequirePermission,
  stampedName,
  type SessionRequest,
} from "@sc/nest-common";
import type { Response } from "express";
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

  @Get("audit-entries/export")
  @RequirePermission("audit:export")
  async exportEntries(
    @Req() { user }: SessionRequest,
    @Query("source") source: unknown,
    @Res() response: Response,
  ) {
    const csv = await this.audit.exportEntries(user, source);
    response.setHeader("Content-Type", "text/csv; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader(
      "Content-Disposition",
      attachmentHeader(`${stampedName("audit-entries")}.csv`),
    );
    response.send(csv);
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
