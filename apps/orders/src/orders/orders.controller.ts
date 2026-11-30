import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Param, Patch, Post, Query, Res } from '@nestjs/common';
import {
  CurrentPrincipal,
  InvalidRequestError,
  PageQueryDto,
  ParseIdPipe,
  RequirePermissions,
  type Page,
  type Principal,
} from '@happy-path/platform';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import type { Response } from 'express';
import { ORDER_STATUSES, type Order, type OrderStatus, type OrderTransition } from '../sales.entities';
import { MAX_LINES, MAX_QUANTITY } from './pricing';
import { OrdersService } from './orders.service';

const ID = /^[A-Za-z0-9_-]{1,64}$/;

export class OrderLineDto {
  @Matches(ID) productId: string;
  @IsInt() @Min(1) @Max(MAX_QUANTITY) quantity: number;
}

export class CreateOrderDto {
  @Matches(ID) customerId: string;
  @IsArray() @ArrayMaxSize(MAX_LINES) @ValidateNested({ each: true }) @Type(() => OrderLineDto) items: OrderLineDto[];
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
}

export class UpdateOrderDto {
  @IsInt() @Min(1) version: number;
  @IsOptional() @Matches(ID) customerId?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(MAX_LINES) @ValidateNested({ each: true }) @Type(() => OrderLineDto) items?: OrderLineDto[];
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
}

export class TransitionDto {
  @IsInt() @Min(1) version: number;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

export class ListOrdersQuery extends PageQueryDto {
  @IsOptional() @IsIn(ORDER_STATUSES) status?: OrderStatus;
  @IsOptional() @Matches(ID) customerId?: string;
  @IsOptional() @Transform(({ value }) => value === 'true' || value === true) @IsBoolean() mine?: boolean;
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,64}$/;

@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  /** Without filters: your own orders. Managers can filter by status (e.g. the SUBMITTED approval queue) or customer. */
  @Get()
  @RequirePermissions('sales.orders.read')
  list(@CurrentPrincipal() actor: Principal, @Query() q: ListOrdersQuery): Promise<Page<Order>> {
    return this.orders.list(actor, { status: q.status, customerId: q.customerId, mine: q.mine }, q.limit, q.cursor);
  }

  @Get(':id')
  @RequirePermissions('sales.orders.read')
  get(@CurrentPrincipal() actor: Principal, @Param('id', ParseIdPipe) id: string): Promise<Order> {
    return this.orders.get(actor, id);
  }

  /**
   * Send an `Idempotency-Key` header (any unique string, 8-64 chars) so a retried request after a timeout
   * returns the first order (200) instead of creating a duplicate (201).
   */
  @Post()
  @RequirePermissions('sales.orders.create')
  async create(
    @CurrentPrincipal() actor: Principal,
    @Body() dto: CreateOrderDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Order> {
    if (idempotencyKey !== undefined && !IDEMPOTENCY_KEY.test(idempotencyKey)) {
      throw new InvalidRequestError('Idempotency-Key must be 8-64 letters, digits, "-" or "_"');
    }
    const { order, created } = await this.orders.create(actor, dto, idempotencyKey);
    res.status(created ? HttpStatus.CREATED : HttpStatus.OK);
    return order;
  }

  /** Edit a DRAFT order (customer, lines, notes). Requires sales.orders.update (own) or update_all. */
  @Patch(':id')
  update(
    @CurrentPrincipal() actor: Principal,
    @Param('id', ParseIdPipe) id: string,
    @Body() dto: UpdateOrderDto,
  ): Promise<Order> {
    return this.orders.update(actor, id, dto);
  }

  @Post(':id/submit')
  @HttpCode(HttpStatus.OK)
  submit(@CurrentPrincipal() a: Principal, @Param('id', ParseIdPipe) id: string, @Body() dto: TransitionDto) {
    return this.change(a, id, 'submit', dto);
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  approve(@CurrentPrincipal() a: Principal, @Param('id', ParseIdPipe) id: string, @Body() dto: TransitionDto) {
    return this.change(a, id, 'approve', dto);
  }

  /** Sends a SUBMITTED order back to DRAFT. `reason` is required. */
  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  reject(@CurrentPrincipal() a: Principal, @Param('id', ParseIdPipe) id: string, @Body() dto: TransitionDto) {
    return this.change(a, id, 'reject', dto);
  }

  @Post(':id/fulfill')
  @HttpCode(HttpStatus.OK)
  fulfill(@CurrentPrincipal() a: Principal, @Param('id', ParseIdPipe) id: string, @Body() dto: TransitionDto) {
    return this.change(a, id, 'fulfill', dto);
  }

  /** `reason` is required. */
  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(@CurrentPrincipal() a: Principal, @Param('id', ParseIdPipe) id: string, @Body() dto: TransitionDto) {
    return this.change(a, id, 'cancel', dto);
  }

  private change(actor: Principal, id: string, action: OrderTransition, dto: TransitionDto): Promise<Order> {
    return this.orders.transition(actor, id, action, dto.version, dto.reason);
  }
}
