import { Injectable, Logger } from "@nestjs/common";
import { CourierEnvironment, CourierProvider } from "@prisma/client";
import { PrismaService } from "@/infrastructure/database/prisma.service";
import { CourierFactory } from "../factories/courier.factory";
import { CourierCredentials } from "../interfaces/courier-adapter.interface";

@Injectable()
export class LocationSyncService {
  private readonly logger = new Logger(LocationSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly courierFactory: CourierFactory
  ) {}

  async syncCitiesFromCourier(
    tenantId: string,
    provider: CourierProvider,
    credentials: CourierCredentials,
    environment: CourierEnvironment
  ) {
    const adapter = this.courierFactory.getAdapter(provider);
    if (!adapter.fetchLocations) {
      return { success: false, syncedCount: 0, message: "Location sync not supported by this courier." };
    }

    const { cities, meta } = await adapter.fetchLocations(credentials, environment);

    // Log API sync attempt
    await this.prisma.courierApiLog.create({
      data: {
        tenantId,
        provider,
        action: "LOCATION_SYNC",
        endpoint: meta.endpoint,
        httpStatus: meta.httpStatus,
        responseBody: meta.responseBody,
        isSuccess: cities.length > 0,
        durationMs: meta.durationMs,
        errorMessage: cities.length === 0 ? "No cities returned from provider" : null,
      },
    });

    if (cities.length === 0) {
      return {
        success: false,
        syncedCount: 0,
        message: "No cities returned from courier API. Check your credentials.",
      };
    }

    // Batch upsert cities safely in chunks of 100
    const chunkSize = 100;
    for (let i = 0; i < cities.length; i += chunkSize) {
      const chunk = cities.slice(i, i + chunkSize);
      await this.prisma.$transaction(
        chunk.map((c) =>
          this.prisma.courierCityCache.upsert({
            where: {
              provider_cityId: {
                provider,
                cityId: c.cityId,
              },
            },
            update: {
              cityName: c.cityName,
              ...(c.provinceId !== undefined ? { provinceId: c.provinceId } : {}),
              ...(c.provinceName !== undefined ? { provinceName: c.provinceName } : {}),
              ...(c.districtId !== undefined ? { districtId: c.districtId } : {}),
              ...(c.districtName !== undefined ? { districtName: c.districtName } : {}),
            },
            create: {
              provider,
              provinceId: c.provinceId ?? null,
              provinceName: c.provinceName ?? null,
              districtId: c.districtId ?? null,
              districtName: c.districtName ?? null,
              cityId: c.cityId,
              cityName: c.cityName,
            },
          })
        )
      );
    }

    this.logger.log(`Synced ${cities.length} cities for ${provider}`);
    return {
      success: true,
      syncedCount: cities.length,
      message: `Synced ${cities.length} delivery cities from ${adapter.getCapabilities().displayName}.`,
    };
  }

  async searchCities(
    provider: CourierProvider,
    search?: string,
    districtId?: number,
    limit = 60
  ) {
    const where: any = { provider };
    if (districtId) {
      where.districtId = Number(districtId);
    }
    if (search?.trim()) {
      where.OR = [
        { cityName: { contains: search.trim(), mode: "insensitive" } },
        { districtName: { contains: search.trim(), mode: "insensitive" } },
      ];
    }

    return this.prisma.courierCityCache.findMany({
      where,
      orderBy: { cityName: "asc" },
      take: Math.min(Number(limit) || 60, 200),
    });
  }

  async listDistricts(provider: CourierProvider) {
    const rows = await this.prisma.courierCityCache.findMany({
      where: { provider, districtId: { not: null } },
      distinct: ["districtId"],
      select: {
        districtId: true,
        districtName: true,
        provinceName: true,
      },
      orderBy: { districtName: "asc" },
    });
    return rows;
  }

  async resolveCityByName(
    provider: CourierProvider,
    cityName?: string | null
  ): Promise<{ cityId: number; cityName: string; districtName?: string | null } | null> {
    if (!cityName?.trim()) return null;
    const cleaned = cityName.trim();

    const exact = await this.prisma.courierCityCache.findFirst({
      where: {
        provider,
        cityName: { equals: cleaned, mode: "insensitive" },
      },
    });
    if (exact) {
      return {
        cityId: exact.cityId,
        cityName: exact.cityName,
        districtName: exact.districtName,
      };
    }

    const partial = await this.prisma.courierCityCache.findFirst({
      where: {
        provider,
        cityName: { contains: cleaned, mode: "insensitive" },
      },
    });
    if (partial) {
      return {
        cityId: partial.cityId,
        cityName: partial.cityName,
        districtName: partial.districtName,
      };
    }

    return null;
  }
}
