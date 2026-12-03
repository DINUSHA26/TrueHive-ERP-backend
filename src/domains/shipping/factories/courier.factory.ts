import { BadRequestException, Injectable } from "@nestjs/common";
import { CourierProvider } from "@prisma/client";
import { TransExpressAdapter } from "../adapters/transexpress.adapter";
import {
  CourierCapabilities,
  ICourierAdapter,
} from "../interfaces/courier-adapter.interface";

export interface CourierCatalogItem {
  provider: CourierProvider;
  displayName: string;
  description: string;
  isImplemented: boolean;
  capabilities?: CourierCapabilities;
  plannedSupportNote?: string;
}

@Injectable()
export class CourierFactory {
  private readonly adapters: Map<CourierProvider, ICourierAdapter>;

  constructor(private readonly transExpressAdapter: TransExpressAdapter) {
    this.adapters = new Map<CourierProvider, ICourierAdapter>([
      [CourierProvider.TRANS_EXPRESS, this.transExpressAdapter],
    ]);
  }

  getAdapter(provider: CourierProvider): ICourierAdapter {
    const adapter = this.adapters.get(provider);
    if (!adapter) {
      throw new BadRequestException(
        `Courier adapter for "${provider}" is not integrated yet. Provide API documentation to activate this adapter.`
      );
    }
    return adapter;
  }

  isImplemented(provider: CourierProvider): boolean {
    return this.adapters.has(provider);
  }

  getCatalog(): CourierCatalogItem[] {
    const transCaps = this.transExpressAdapter.getCapabilities();

    return [
      {
        provider: CourierProvider.TRANS_EXPRESS,
        displayName: transCaps.displayName,
        description: transCaps.description,
        isImplemented: true,
        capabilities: transCaps,
      },
      {
        provider: CourierProvider.KOOMBIYO,
        displayName: "Koombiyo Delivery",
        description: "Island-wide Sri Lankan e-commerce courier & COD specialist.",
        isImplemented: this.adapters.has(CourierProvider.KOOMBIYO),
        plannedSupportNote: "Adapter slot ready — awaiting API documentation.",
      },
      {
        provider: CourierProvider.PROMPT_EXPRESS,
        displayName: "Prompt Express (PromptX)",
        description: "Nationwide parcel delivery with express hub network.",
        isImplemented: this.adapters.has(CourierProvider.PROMPT_EXPRESS),
        plannedSupportNote: "Adapter slot ready — awaiting API documentation.",
      },
      {
        provider: CourierProvider.DOMEX,
        displayName: "Domex Courier",
        description: "Domestic express courier & logistics service.",
        isImplemented: this.adapters.has(CourierProvider.DOMEX),
        plannedSupportNote: "Adapter slot ready — awaiting API documentation.",
      },
      {
        provider: CourierProvider.FARDAR_EXPRESS,
        displayName: "Fardar Express",
        description: "COD & B2C commercial courier network.",
        isImplemented: this.adapters.has(CourierProvider.FARDAR_EXPRESS),
        plannedSupportNote: "Adapter slot ready — awaiting API documentation.",
      },
      {
        provider: CourierProvider.PRONTO,
        displayName: "Pronto Lanka",
        description: "Island-wide logistics and parcel distribution.",
        isImplemented: this.adapters.has(CourierProvider.PRONTO),
        plannedSupportNote: "Adapter slot ready — awaiting API documentation.",
      },
      {
        provider: CourierProvider.ROYAL_EXPRESS,
        displayName: "Royal Express",
        description: "E-commerce COD & fulfillment courier partner.",
        isImplemented: this.adapters.has(CourierProvider.ROYAL_EXPRESS),
        plannedSupportNote: "Adapter slot ready — awaiting API documentation.",
      },
    ];
  }
}
