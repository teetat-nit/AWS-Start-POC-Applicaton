import { Body, Controller, Get, Inject, Injectable, Param, Patch, Post, Query } from '@nestjs/common';
import { NotFoundError, PageQueryDto, ParseIdPipe, RequirePermissions, type Page } from '@happy-path/platform';
import { Transform } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { SALES_CONFIG, type SalesConfig } from '../config/sales-config';
import type { Product } from '../sales.entities';
import { ProductsRepository } from '../storage/sales.repositories';

/** Prices are integers in minor units (e.g. 12900 = 129.00 THB). Max 1 billion major units. */
const MAX_PRICE = 100_000_000_000;

export class CreateProductDto {
  @Matches(/^[A-Za-z0-9._-]{1,40}$/, { message: 'sku may only contain letters, digits, ".", "_" and "-"' })
  sku: string;
  @IsString() @MinLength(1) @MaxLength(200) name: string;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsInt() @Min(0) @Max(MAX_PRICE) unitPrice: number;
}

export class UpdateProductDto {
  @IsInt() @Min(1) version: number;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(200) name?: string;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @IsInt() @Min(0) @Max(MAX_PRICE) unitPrice?: number;
  @IsOptional() @IsBoolean() active?: boolean;
}

export class ListProductsQuery extends PageQueryDto {
  /** ?includeInactive=true to see deactivated products too. */
  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  includeInactive?: boolean;
}

@Injectable()
export class ProductsService {
  constructor(
    private readonly products: ProductsRepository,
    @Inject(SALES_CONFIG) private readonly config: SalesConfig,
  ) {}

  async create(dto: CreateProductDto): Promise<Product> {
    const now = new Date().toISOString();
    const product: Product = {
      id: randomUUID(),
      sku: dto.sku.toUpperCase(),
      name: dto.name.trim(),
      description: dto.description?.trim() ?? '',
      unitPrice: dto.unitPrice,
      currency: this.config.currency,
      active: true,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    await this.products.create(product);
    return product;
  }

  async get(id: string): Promise<Product> {
    const product = await this.products.get(id);
    if (!product) throw new NotFoundError('Product', id);
    return product;
  }

  list(includeInactive: boolean, limit?: number, cursor?: string): Promise<Page<Product>> {
    return this.products.list(!includeInactive, limit, cursor);
  }

  async update(id: string, { version, ...changes }: UpdateProductDto): Promise<Product> {
    const current = await this.get(id);
    const updated: Product = {
      ...current,
      name: changes.name?.trim() ?? current.name,
      description: changes.description?.trim() ?? current.description,
      unitPrice: changes.unitPrice ?? current.unitPrice,
      active: changes.active ?? current.active,
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
    };
    await this.products.update(updated, version);
    return updated;
  }
}

@Controller('products')
export class ProductsController {
  constructor(private readonly service: ProductsService) {}

  @Get()
  @RequirePermissions('sales.products.read')
  list(@Query() q: ListProductsQuery): Promise<Page<Product>> {
    return this.service.list(q.includeInactive ?? false, q.limit, q.cursor);
  }

  @Get(':id')
  @RequirePermissions('sales.products.read')
  get(@Param('id', ParseIdPipe) id: string): Promise<Product> {
    return this.service.get(id);
  }

  @Post()
  @RequirePermissions('sales.products.write')
  create(@Body() dto: CreateProductDto): Promise<Product> {
    return this.service.create(dto);
  }

  /** Products are never deleted (orders reference them): set active=false instead. */
  @Patch(':id')
  @RequirePermissions('sales.products.write')
  update(@Param('id', ParseIdPipe) id: string, @Body() dto: UpdateProductDto): Promise<Product> {
    return this.service.update(id, dto);
  }
}
