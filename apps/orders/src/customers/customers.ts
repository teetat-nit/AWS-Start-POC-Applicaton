import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Injectable, Param, Patch, Post, Query } from '@nestjs/common';
import { NotFoundError, PageQueryDto, ParseIdPipe, RequirePermissions, type Page } from '@happy-path/platform';
import { Type } from 'class-transformer';
import { IsEmail, IsInt, IsOptional, IsString, Matches, MaxLength, Min, MinLength } from 'class-validator';
import { randomUUID } from 'node:crypto';
import type { Customer } from '../sales.entities';
import { CustomersRepository } from '../storage/sales.repositories';

export class CreateCustomerDto {
  @IsString() @MinLength(1) @MaxLength(200) name: string;
  @IsOptional() @IsEmail() @MaxLength(254) email?: string;
  @IsOptional() @Matches(/^[0-9+()\-\s]{3,30}$/) phone?: string;
  @IsOptional() @IsString() @MaxLength(30) taxId?: string;
  @IsOptional() @IsString() @MaxLength(500) address?: string;
}

export class UpdateCustomerDto {
  @IsInt() @Min(1) version: number;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(200) name?: string;
  @IsOptional() @IsEmail() @MaxLength(254) email?: string;
  @IsOptional() @Matches(/^[0-9+()\-\s]{3,30}$/) phone?: string;
  @IsOptional() @IsString() @MaxLength(30) taxId?: string;
  @IsOptional() @IsString() @MaxLength(500) address?: string;
}

export class VersionQueryDto {
  @Type(() => Number) @IsInt() @Min(1) version: number;
}

@Injectable()
export class CustomersService {
  constructor(private readonly customers: CustomersRepository) {}

  async create(dto: CreateCustomerDto): Promise<Customer> {
    const now = new Date().toISOString();
    const customer: Customer = { id: randomUUID(), ...trimAll(dto), version: 1, createdAt: now, updatedAt: now };
    await this.customers.create(customer);
    return customer;
  }

  async get(id: string): Promise<Customer> {
    const customer = await this.customers.get(id);
    if (!customer) throw new NotFoundError('Customer', id);
    return customer;
  }

  list(limit?: number, cursor?: string): Promise<Page<Customer>> {
    return this.customers.list(limit, cursor);
  }

  async update(id: string, { version, ...changes }: UpdateCustomerDto): Promise<Customer> {
    const current = await this.get(id);
    const updated: Customer = {
      ...current,
      ...trimAll(changes),
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
    };
    await this.customers.update(updated, version);
    return updated;
  }

  async delete(id: string, version: number): Promise<void> {
    await this.customers.delete(id, version);
  }
}

@Controller('customers')
export class CustomersController {
  constructor(private readonly service: CustomersService) {}

  @Get()
  @RequirePermissions('sales.customers.read')
  list(@Query() q: PageQueryDto): Promise<Page<Customer>> {
    return this.service.list(q.limit, q.cursor);
  }

  @Get(':id')
  @RequirePermissions('sales.customers.read')
  get(@Param('id', ParseIdPipe) id: string): Promise<Customer> {
    return this.service.get(id);
  }

  @Post()
  @RequirePermissions('sales.customers.write')
  create(@Body() dto: CreateCustomerDto): Promise<Customer> {
    return this.service.create(dto);
  }

  @Patch(':id')
  @RequirePermissions('sales.customers.write')
  update(@Param('id', ParseIdPipe) id: string, @Body() dto: UpdateCustomerDto): Promise<Customer> {
    return this.service.update(id, dto);
  }

  /** Orders keep a snapshot of the customer name, so deleting a customer never changes past orders. */
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions('sales.customers.delete')
  delete(@Param('id', ParseIdPipe) id: string, @Query() q: VersionQueryDto): Promise<void> {
    return this.service.delete(id, q.version);
  }
}

/** Trims strings and drops fields that were not sent (DTO instances define every property, even if undefined). */
function trimAll<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]),
  ) as T;
}
