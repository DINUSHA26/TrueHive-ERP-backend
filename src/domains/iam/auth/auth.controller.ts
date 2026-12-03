import { Controller, Post, Body, Get, Res, Req } from "@nestjs/common";
import { ApiTags, ApiOperation } from "@nestjs/swagger";
import { Response, Request } from "express";
import { AuthService } from "./auth.service";
import { LoginDto } from "./dto/login.dto";
import { RegisterTenantDto } from "./dto/register.dto";
import { Public } from "@/common/decorators/roles.decorator";
import { CurrentUser } from "@/common/decorators/current-user.decorator";
import * as jwt from "jsonwebtoken";

@ApiTags("IAM")
@Controller("auth")
export class AuthController {
  private readonly jwtSecret =
    process.env.JWT_SECRET || "truehive-super-secret-jwt-key-change-in-production-2026";

  constructor(private readonly authService: AuthService) {}

  private setSessionCookies(res: Response, token: string) {
    const cookieOptions = {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: (process.env.NODE_ENV === "production" ? "none" : "lax") as any,
      maxAge: 7 * 24 * 60 * 60 * 1000,
      path: "/",
    };
    res.cookie("truehive_token", token, cookieOptions);
    res.cookie("truehive_auth_token", token, cookieOptions);
  }

  @Public()
  @Get("workspaces")
  @ApiOperation({ summary: "List authorized TrueHive & HumanTec workspace registration status" })
  async getWorkspaces() {
    return this.authService.getAllowedWorkspacesStatus();
  }

  @Public()
  @Post("register")
  @ApiOperation({
    summary: "Claim an authorized workspace (strictly TrueHive or HumanTec only)",
  })
  async register(
    @Body() registerDto: RegisterTenantDto,
    @Res({ passthrough: true }) res: Response
  ) {
    const result = await this.authService.registerWorkspace(registerDto);
    this.setSessionCookies(res, result.token);
    return result;
  }

  @Public()
  @Post("login")
  @ApiOperation({ summary: "User authentication & tenant-scoped JWT token generation" })
  async login(@Body() loginDto: LoginDto, @Res({ passthrough: true }) res: Response) {
    const result = await this.authService.login(loginDto);
    this.setSessionCookies(res, result.token);
    return result;
  }

  @Public()
  @Post("logout")
  @ApiOperation({ summary: "Clear auth cookie session" })
  async logout(@Res({ passthrough: true }) res: Response) {
    const clearOptions = {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: (process.env.NODE_ENV === "production" ? "none" : "lax") as any,
      path: "/",
    };
    res.clearCookie("truehive_token", clearOptions);
    res.clearCookie("truehive_auth_token", clearOptions);
    return { success: true, message: "Logged out successfully" };
  }

  @Public()
  @Get("me")
  @ApiOperation({ summary: "Get current authenticated profile, tenant & permissions" })
  async getProfile(@Req() req: Request) {
    const authHeader = req.headers.authorization;
    const cookieToken =
      req.cookies?.["truehive_token"] ||
      req.cookies?.["truehive_auth_token"];

    let token = "";
    if (authHeader && authHeader.startsWith("Bearer ")) {
      token = authHeader.split(" ")[1];
    } else if (cookieToken) {
      token = cookieToken;
    }

    if (!token) {
      return { authenticated: false, user: null, tenant: null };
    }

    try {
      const verifyFn = (jwt as any).verify || (jwt as any).default?.verify;
      const decoded = verifyFn(token, this.jwtSecret) as any;
      if (!decoded.tenantId && decoded.role !== "PLATFORM_SUPER_ADMIN") {
        return { authenticated: false, user: null, tenant: null };
      }
      const fullProfile = await this.authService.validateUserById(decoded.id || decoded.sub);
      const { tenant, ...userFields } = fullProfile;
      return {
        authenticated: true,
        user: userFields,
        tenant,
      };
    } catch {
      return { authenticated: false, user: null, tenant: null };
    }
  }

  @Post("change-password")
  @ApiOperation({ summary: "Update logged-in user's password" })
  async changePassword(
    @CurrentUser() user: { id: string },
    @Body() body: { currentPassword?: string; newPassword: string }
  ) {
    return this.authService.changePassword(user?.id, body);
  }
}
