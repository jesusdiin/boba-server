/// Espejo de `permissionsFor` de la app (boba_pos/lib/features/users/domain/
/// permissions.dart). Si cambia allá, cambia aquí.
export type Permission =
  | 'sell'
  | 'takeOrders'
  | 'history'
  | 'cashShift'
  | 'expenses'
  | 'inventoryView'
  | 'inventoryEntries'
  | 'inventoryAdjust'
  | 'dashboard'
  | 'manageUsers'
  | 'manageDevices'
  | 'manageCatalog'
  | 'markSoldOut'
  | 'manageAppearance'
  | 'manageBusiness'
  /// Cancelar un movimiento de caja (contramovimiento con `reversesId`).
  | 'cancelCashMovements'
  /// Plan y pago, sucursales y nombre del negocio (solo el Dueño).
  | 'manageOrganization';

const CASHIER: ReadonlySet<Permission> = new Set([
  'sell',
  'takeOrders',
  'history',
  'cashShift',
  'expenses',
  'inventoryView',
  'inventoryEntries',
  'markSoldOut',
]);

export function roleCan(role: string, permission: Permission): boolean {
  switch (role) {
    case 'owner':
      return true;
    // Gerente de su sucursal: todo menos lo de la organización.
    case 'admin':
      return permission !== 'manageOrganization';
    case 'cashier':
      return CASHIER.has(permission);
    case 'waiter':
      return permission === 'takeOrders';
    default:
      return false;
  }
}

type Payload = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const obj = (v: unknown): Payload | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Payload) : null;

/// Quién hizo la operación (`null`: seed/configuración, sin sesión) y qué
/// permiso exige.
export function actorAndPermission(
  type: string,
  payload: Payload,
): { actor: string | null; permission: Permission } | null {
  switch (type) {
    case 'sale.created':
      return { actor: str(obj(payload.sale)?.userId), permission: 'sell' };
    case 'cash_movement.created':
      return {
        actor: str(payload.userId),
        // Un contramovimiento cancela otro: solo Admin y Dueño.
        permission: payload.reversesId != null ? 'cancelCashMovements' : 'expenses',
      };
    case 'supply_movement.created':
      return {
        actor: str(payload.userId),
        permission:
          payload.kind === 'entry' || payload.kind === 'waste'
            ? 'inventoryEntries'
            : 'inventoryAdjust',
      };
    case 'shift.opened':
      return { actor: str(payload.openedByUserId), permission: 'cashShift' };
    case 'shift.closed':
      return { actor: str(payload.closedByUserId), permission: 'cashShift' };
    case 'incoming_order.created':
    case 'incoming_order.prep_changed':
      return { actor: str(payload.createdByUserId), permission: 'takeOrders' };
    // Quien cancela (apps viejas no lo mandan: se valida a quien lo creó).
    case 'incoming_order.cancelled':
      return {
        actor: str(payload.cancelledByUserId) ?? str(payload.createdByUserId),
        permission: 'takeOrders',
      };
    case 'branch.theme_set':
      return { actor: str(payload.userId), permission: 'manageAppearance' };
    case 'branch.details_set':
      return { actor: str(payload.userId), permission: 'manageBusiness' };
    // `actorUserId`: quién hizo el cambio (la app lo manda desde que existe
    // el rol Dueño; las versiones viejas no, ver `REQUIRE_EVENT_ACTOR`).
    case 'user.created':
    case 'user.updated':
      return { actor: str(payload.actorUserId), permission: 'manageUsers' };
    case 'category.upserted':
    case 'product.upserted':
    case 'modifier_group.upserted':
    case 'modifier_option.upserted':
    case 'product_modifier_group.upserted':
    case 'product_modifier_group.removed':
      return { actor: str(payload.actorUserId), permission: 'manageCatalog' };
    case 'supply.upserted':
      return { actor: str(payload.actorUserId), permission: 'inventoryAdjust' };
    case 'partner.upserted':
      return { actor: str(payload.actorUserId), permission: 'manageCatalog' };
    // Pagarle a un tercero es dinero de la caja, como cerrar el turno.
    case 'partner_settlement.created':
      return { actor: str(payload.userId), permission: 'cashShift' };
    default:
      return null;
  }
}

/// Tipos cuyo actor se exige con `REQUIRE_EVENT_ACTOR` (fuera del arranque
/// de la sucursal): quién cambia usuarios, catálogo e insumos.
export const ACTOR_REQUIRED_TYPES: ReadonlySet<string> = new Set([
  'user.created',
  'user.updated',
  'category.upserted',
  'product.upserted',
  'modifier_group.upserted',
  'modifier_option.upserted',
  'product_modifier_group.upserted',
  'product_modifier_group.removed',
  'supply.upserted',
  'partner.upserted',
]);
