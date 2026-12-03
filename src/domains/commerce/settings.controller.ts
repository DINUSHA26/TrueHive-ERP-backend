import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  BadRequestException,
  ConflictException,
} from "@nestjs/common";
import { ApiTags, ApiOperation, ApiBearerAuth } from "@nestjs/swagger";
import { CurrentTenantId } from "@/common/decorators/current-user.decorator";
import { Roles } from "@/common/decorators/roles.decorator";
import { PrismaService } from "@/infrastructure/database/prisma.service";
import { HotQueryCache } from "@/common/cache/hot-query-cache";
import * as bcrypt from "bcryptjs";

@ApiTags("Settings")
@ApiBearerAuth()
@Controller("settings")
export class SettingsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @ApiOperation({ summary: "Get tenant-scoped configuration settings & staff directory" })
  async getSettings(@CurrentTenantId() tenantId: string) {
    if (!tenantId) {
      throw new BadRequestException("Active business tenant context is required");
    }

    return HotQueryCache.getOrCompute(tenantId, "settings", 30_000, () =>
      this.computeSettings(tenantId)
    );
  }

  private async computeSettings(tenantId: string) {

    const [tenant, users] = await Promise.all([
      this.prisma.tenant.findUnique({
        where: { id: tenantId },
        include: {
          whatsappConfig: {
            select: {
              isConnected: true,
              phoneNumberId: true,
              wabaId: true,
              displayPhoneNumber: true,
              verifiedBusinessName: true,
              isAiAutoReplyEnabled: true,
            },
          },
        },
      }),
      this.prisma.user.findMany({
        where: {
          tenantId,
          isActive: true,
        },
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          role: true,
          isActive: true,
          createdAt: true,
        },
        orderBy: { createdAt: "desc" },
      }),
    ]);

    const settings = {
      businessName: tenant?.name || "Workspace",
      slug: tenant?.slug || "",
      email: tenant?.email || "",
      phone: tenant?.phone || "",
      address: tenant?.address || "",
      city: tenant?.city || "",
      currency: tenant?.currency || "LKR",
      country: "Sri Lanka",
      taxRate: tenant?.taxRate ?? 0,
      whatsappEnabled: Boolean(tenant?.whatsappConfig?.isConnected),
      aiMode: tenant?.whatsappConfig?.isAiAutoReplyEnabled === false ? "MANUAL" : "AUTONOMOUS",
      aiSystemInstructions: tenant?.aiSystemInstructions || "",
      posReceiptHeader: tenant?.receiptHeader || tenant?.name || "",
      posReceiptFooter:
        tenant?.receiptFooter || `Thank you for choosing ${tenant?.name || "us"}!`,
      logoUrl: tenant?.logoUrl || null,
      documentTemplate: (tenant as any)?.documentTemplate || null,
      thermalPrinterWidth: "80mm",
      autoDeductBomOnProcessing: true,
      autoSendOrderStatusWhatsApp: true,
      googleLiveDocId: tenant?.googleLiveDocId || "",
      googleLiveSheetId: tenant?.googleLiveSheetId || "",
      googleServiceEmail:
        process.env.GOOGLE_CLIENT_EMAIL ||
        "truehive-reporter@your-project.iam.gserviceaccount.com",
    };

    return {
      success: true,
      settings,
      tenant,
      users,
      roles: [
        "TENANT_OWNER",
        "SUPER_ADMIN",
        "MANAGER",
        "CASHIER_POS",
        "SUPPORT_AGENT",
        "INVENTORY_STAFF",
        "ACCOUNTANT",
      ],
    };
  }

  @Post()
  @Roles("TENANT_OWNER", "SUPER_ADMIN", "MANAGER")
  @ApiOperation({ summary: "Save tenant settings or create tenant staff member" })
  async saveSettings(@CurrentTenantId() tenantId: string, @Body() body: any) {
    if (!tenantId) {
      throw new BadRequestException("Active business tenant context is required");
    }

    if (body.action === "CREATE_STAFF") {
      const email = String(body.email || "")
        .toLowerCase()
        .trim();
      if (!email) {
        throw new BadRequestException("Staff email address is required");
      }

      const name = String(body.name || "Staff Member").trim();
      const role =
        body.role === "PLATFORM_SUPER_ADMIN" ? "MANAGER" : body.role || "CASHIER_POS";
      const rawPass = body.password || "Workspace#Staff@2026";

      const existingEmailUser = await this.prisma.user.findUnique({ where: { email } });

      if (existingEmailUser && existingEmailUser.tenantId !== tenantId) {
        throw new ConflictException(
          "This email address is already registered to another workspace."
        );
      }

      const hashFn = (bcrypt as any).hash || (bcrypt as any).default?.hash;
      const passwordHash = await hashFn(rawPass, 10);

      if (existingEmailUser) {
        const updated = await this.prisma.user.update({
          where: { id: existingEmailUser.id },
          data: { name, role, isActive: true },
        });
        return { success: true, user: updated, message: "Staff user updated" };
      }

      const user = await this.prisma.user.create({
        data: {
          tenantId,
          name,
          email,
          role,
          passwordHash,
          isActive: true,
          permissions: ["DASHBOARD"],
        },
      });

      return { success: true, user, message: "Staff user created successfully" };
    }

    return this.patchSettings(tenantId, body);
  }

  @Patch()
  @Roles("TENANT_OWNER", "SUPER_ADMIN", "MANAGER")
  @ApiOperation({ summary: "Update tenant business configuration settings" })
  async patchSettings(@CurrentTenantId() tenantId: string, @Body() body: any) {
    if (!tenantId) {
      throw new BadRequestException("Active business tenant context is required");
    }

    const s = body?.settings || body || {};

    let mergedDocTemplate: any = undefined;
    if (s.documentTemplate && typeof s.documentTemplate === "object") {
      const existing = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { documentTemplate: true },
      });
      const currentTpl =
        existing &&
        typeof existing.documentTemplate === "object" &&
        existing.documentTemplate
          ? (existing.documentTemplate as Record<string, any>)
          : {};
      mergedDocTemplate = {
        ...currentTpl,
        ...s.documentTemplate,
      };
    }

    const nextLogoUrl =
      s.logoUrl !== undefined
        ? s.logoUrl || null
        : mergedDocTemplate?.logoUrl !== undefined
        ? mergedDocTemplate.logoUrl || null
        : undefined;

    const updatedTenant = await this.prisma.tenant.update({
      where: { id: tenantId },
      data: {
        ...(s.businessName ? { name: String(s.businessName).trim() } : {}),
        ...(s.phone !== undefined
          ? { phone: s.phone ? String(s.phone).trim() : null }
          : {}),
        ...(s.address !== undefined
          ? { address: s.address ? String(s.address).trim() : null }
          : {}),
        ...(s.city !== undefined
          ? { city: s.city ? String(s.city).trim() : null }
          : {}),
        ...(s.currency ? { currency: String(s.currency).trim() } : {}),
        ...(s.taxRate !== undefined ? { taxRate: Number(s.taxRate) || 0 } : {}),
        ...(s.posReceiptHeader !== undefined
          ? { receiptHeader: s.posReceiptHeader || null }
          : {}),
        ...(s.posReceiptFooter !== undefined
          ? { receiptFooter: s.posReceiptFooter || null }
          : {}),
        ...(nextLogoUrl !== undefined ? { logoUrl: nextLogoUrl } : {}),
        ...(mergedDocTemplate !== undefined
          ? { documentTemplate: mergedDocTemplate }
          : {}),
        ...(s.aiSystemInstructions !== undefined
          ? { aiSystemInstructions: s.aiSystemInstructions || null }
          : {}),
        ...(s.googleLiveDocId !== undefined
          ? {
              googleLiveDocId: s.googleLiveDocId
                ? String(s.googleLiveDocId).trim()
                : null,
            }
          : {}),
        ...(s.googleLiveSheetId !== undefined
          ? {
              googleLiveSheetId: s.googleLiveSheetId
                ? String(s.googleLiveSheetId).trim()
                : null,
            }
          : {}),
      },
    });

    return {
      success: true,
      tenant: updatedTenant,
      settings: {
        businessName: updatedTenant.name,
        slug: updatedTenant.slug,
        email: updatedTenant.email,
        phone: updatedTenant.phone,
        address: updatedTenant.address,
        city: updatedTenant.city,
        currency: updatedTenant.currency,
        taxRate: updatedTenant.taxRate,
        logoUrl: updatedTenant.logoUrl,
        documentTemplate: updatedTenant.documentTemplate || null,
        posReceiptHeader: updatedTenant.receiptHeader,
        posReceiptFooter: updatedTenant.receiptFooter,
        aiSystemInstructions: updatedTenant.aiSystemInstructions,
        googleLiveDocId: updatedTenant.googleLiveDocId || "",
        googleLiveSheetId: updatedTenant.googleLiveSheetId || "",
        googleServiceEmail:
          process.env.GOOGLE_CLIENT_EMAIL ||
          "truehive-reporter@your-project.iam.gserviceaccount.com",
      },
    };
  }
}
