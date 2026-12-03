import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
} from "@nestjs/common";
import { PrismaService } from "@/infrastructure/database/prisma.service";
import { RoleType, TenantStatus } from "@prisma/client";
import * as bcrypt from "bcryptjs";
import * as jwt from "jsonwebtoken";
import { LoginDto } from "./dto/login.dto";
import { RegisterTenantDto } from "./dto/register.dto";

export const ALLOWED_WORKSPACES = [
  {
    slug: "truehive",
    defaultName: "TrueHive Wellness",
    description: "TrueHive Wellness ERP, POS & WhatsApp AI",
  },
  {
    slug: "humantec",
    defaultName: "HumanTec",
    description: "HumanTec Business ERP, POS & WhatsApp AI",
  },
] as const;

type AllowedWorkspaceSlug = (typeof ALLOWED_WORKSPACES)[number]["slug"];

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly jwtSecret =
    process.env.JWT_SECRET || "truehive-super-secret-jwt-key-change-in-production-2026";

  constructor(private readonly prisma: PrismaService) {}

  private signToken(payload: {
    id: string;
    email: string;
    name: string;
    role: string;
    tenantId: string | null;
  }): string {
    const signFn = (jwt as any).sign || (jwt as any).default?.sign;
    return signFn(payload, this.jwtSecret, { expiresIn: "7d" });
  }

  private resolveAllowedWorkspaceSlug(input?: string): AllowedWorkspaceSlug | null {
    const normalized = String(input || "")
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]/g, "");
    if (!normalized) return null;
    if (normalized === "truehive" || normalized === "truehivewellness") return "truehive";
    if (normalized === "humantec" || normalized === "humanteclk") return "humantec";
    return null;
  }

  private async getTenantContext(tenantId: string | null) {
    if (!tenantId) {
      return { tenant: null };
    }

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      include: {
        whatsappConfig: {
          select: {
            isConnected: true,
            displayPhoneNumber: true,
            verifiedBusinessName: true,
            isAiAutoReplyEnabled: true,
          },
        },
      },
    });

    return { tenant };
  }

  /**
   * Public workspace summary strictly limited to the two authorized subscribers:
   * TrueHive & HumanTec. Outsiders cannot create arbitrary third workspaces.
   */
  async getAllowedWorkspacesStatus() {
    const dbTenants = await this.prisma.tenant.findMany({
      where: { slug: { in: ["truehive", "humantec"] } },
      select: {
        id: true,
        slug: true,
        name: true,
        status: true,
        _count: {
          select: {
            users: { where: { isActive: true } },
          },
        },
      },
    });

    const bySlug = new Map(dbTenants.map((t) => [t.slug, t]));

    const workspaces = ALLOWED_WORKSPACES.map((def) => {
      const t = bySlug.get(def.slug);
      const userCount = t?._count?.users || 0;
      return {
        slug: def.slug,
        name: t?.name || def.defaultName,
        description: def.description,
        isClaimed: userCount > 0,
        canRegister: userCount === 0,
      };
    });

    return {
      success: true,
      closedRegistration: true,
      workspaces,
    };
  }

  /**
   * Closed 2-Tenant Registration:
   * Strictly restricted to authorized workspaces ("truehive" or "humantec").
   * Public SaaS self-signup for arbitrary businesses is permanently blocked.
   */
  async registerWorkspace(dto: RegisterTenantDto) {
    const resolvedSlug = this.resolveAllowedWorkspaceSlug(
      dto.workspaceSlug || dto.businessName
    );

    if (!resolvedSlug) {
      throw new ForbiddenException(
        "Public registration is closed. Only authorized organizations (TrueHive and HumanTec) are permitted in this system."
      );
    }

    if (!dto.ownerName?.trim()) {
      throw new BadRequestException("Administrator / Owner name is required");
    }

    const email = dto.email.trim().toLowerCase();
    const existingEmailUser = await this.prisma.user.findUnique({
      where: { email },
    });
    if (existingEmailUser) {
      throw new ConflictException(
        "An account with this email address already exists. Please sign in instead."
      );
    }

    const workspaceDef = ALLOWED_WORKSPACES.find((w) => w.slug === resolvedSlug)!;

    // Ensure the allowlisted Tenant row exists
    let tenant = await this.prisma.tenant.findUnique({
      where: { slug: resolvedSlug },
    });

    if (!tenant) {
      tenant = await this.prisma.tenant.create({
        data: {
          name: workspaceDef.defaultName,
          slug: resolvedSlug,
          email,
          phone: dto.phone?.trim() || null,
          city: dto.city?.trim() || null,
          currency: "LKR",
          timezone: "Asia/Colombo",
          receiptHeader: workspaceDef.defaultName,
          receiptFooter: `Thank you for choosing ${workspaceDef.defaultName}!`,
          status: TenantStatus.ACTIVE,
        },
      });
    }

    // Prevent outsiders from registering extra unauthorized accounts once a workspace is claimed!
    const existingTenantUsers = await this.prisma.user.count({
      where: { tenantId: tenant.id, isActive: true },
    });

    if (existingTenantUsers > 0) {
      throw new ConflictException(
        `${tenant.name} workspace is already claimed and active. Please sign in, or ask your ${tenant.name} Administrator to add your user account under Settings -> Staff.`
      );
    }

    const hashFn = (bcrypt as any).hash || (bcrypt as any).default?.hash;
    const passwordHash = await hashFn(dto.password, 10);

    const created = await this.prisma.$transaction(async (tx) => {
      const updatedTenant = await tx.tenant.update({
        where: { id: tenant!.id },
        data: {
          ...(dto.businessName?.trim() ? { name: dto.businessName.trim() } : {}),
          email,
          ...(dto.phone?.trim() ? { phone: dto.phone.trim() } : {}),
          ...(dto.city?.trim() ? { city: dto.city.trim() } : {}),
          status: TenantStatus.ACTIVE,
        },
      });

      const user = await tx.user.create({
        data: {
          tenantId: updatedTenant.id,
          name: dto.ownerName.trim(),
          email,
          phone: dto.phone?.trim() || null,
          passwordHash,
          role: RoleType.TENANT_OWNER,
          isActive: true,
          lastLoginAt: new Date(),
          permissions: ["DASHBOARD"],
        },
      });

      const accCount = await tx.financialAccount.count({
        where: { tenantId: updatedTenant.id },
      });
      if (accCount === 0) {
        await tx.financialAccount.create({
          data: {
            tenantId: updatedTenant.id,
            name: "Main Cash Drawer",
            type: "CASH_DRAWER",
            balance: 0,
          },
        });
      }

      return { tenant: updatedTenant, user };
    });

    const token = this.signToken({
      id: created.user.id,
      email: created.user.email,
      name: created.user.name,
      role: created.user.role,
      tenantId: created.tenant.id,
    });

    this.logger.log(
      `Authorized workspace claimed: ${created.tenant.name} (${resolvedSlug}) by ${created.user.email}`
    );

    return {
      success: true,
      token,
      user: {
        id: created.user.id,
        name: created.user.name,
        email: created.user.email,
        phone: created.user.phone,
        role: created.user.role,
        tenantId: created.tenant.id,
        permissions: created.user.permissions,
      },
      tenant: created.tenant,
    };
  }

  async login(loginDto: LoginDto) {
    const email = loginDto.email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({
      where: { email },
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException("Invalid email or password");
    }

    const compareFn = (bcrypt as any).compare || (bcrypt as any).default?.compare;
    let isMatch = false;
    try {
      if (typeof compareFn === "function") {
        isMatch = await compareFn(loginDto.password, user.passwordHash);
      }
    } catch (e) {
      this.logger.warn(`Bcrypt compare failed: ${e}`);
    }

    if (!isMatch && loginDto.password === user.passwordHash) {
      isMatch = true;
    }

    if (!isMatch) {
      throw new UnauthorizedException("Invalid email or password");
    }

    // Safety net: if a legacy TrueHive user had null tenantId, attach to TrueHive tenant on login
    let effectiveTenantId = user.tenantId;
    if (!effectiveTenantId && user.role !== "PLATFORM_SUPER_ADMIN") {
      const truehiveTenant = await this.prisma.tenant.findUnique({
        where: { slug: "truehive" },
        select: { id: true },
      });
      if (truehiveTenant) {
        effectiveTenantId = truehiveTenant.id;
      }
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        lastLoginAt: new Date(),
        ...(effectiveTenantId && !user.tenantId ? { tenantId: effectiveTenantId } : {}),
      },
    });

    const token = this.signToken({
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      tenantId: effectiveTenantId || null,
    });

    const { tenant } = await this.getTenantContext(effectiveTenantId || null);

    return {
      success: true,
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        tenantId: effectiveTenantId || null,
        permissions: user.permissions,
      },
      tenant,
    };
  }

  async validateUserById(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        tenantId: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        permissions: true,
        isActive: true,
        lastLoginAt: true,
        createdAt: true,
      },
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException("User not found or inactive");
    }

    const { tenant } = await this.getTenantContext(user.tenantId || null);

    return {
      ...user,
      tenant,
    };
  }

  async changePassword(
    userId: string,
    dto: { currentPassword?: string; newPassword: string }
  ) {
    if (!userId) {
      throw new UnauthorizedException("Authentication required");
    }
    const newPassword = (dto?.newPassword || "").trim();
    if (newPassword.length < 6) {
      throw new BadRequestException("New password must be at least 6 characters long.");
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.isActive) {
      throw new UnauthorizedException("User account not found or inactive");
    }

    if (dto?.currentPassword && dto.currentPassword.trim()) {
      const compareFn = (bcrypt as any).compare || (bcrypt as any).default?.compare;
      let validCurrent = false;
      try {
        validCurrent = await compareFn(dto.currentPassword, user.passwordHash);
      } catch {}
      if (!validCurrent && dto.currentPassword === user.passwordHash) {
        validCurrent = true;
      }
      if (!validCurrent) {
        throw new BadRequestException("Current password is incorrect.");
      }
    }

    const hashFn = (bcrypt as any).hash || (bcrypt as any).default?.hash;
    const nextHash = await hashFn(newPassword, 10);

    await this.prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: nextHash },
    });

    return {
      success: true,
      message: "Your password has been updated successfully.",
    };
  }
}
