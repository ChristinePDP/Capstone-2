// backend/services/orders.service.js
import crypto from 'crypto';
import { OrdersModel } from '../model/orders.model.js';
import { CheckoutReservationModel } from '../model/checkoutReservation.model.js';
import { emitRealtimeChange } from './realtime.service.js';
import { OrderItemsModel } from '../model/orderItems.model.js';
import { ProductModel } from '../model/product.model.js';
import { RecipeModel } from '../model/recipe.model.js';
import { MaterialModel } from '../model/material.model.js';
import { supabase } from '../config/supabase.js';
import { TransactionCorrectionModel } from '../model/transactionCorrection.model.js';

// Pinapayagang statuses lang — ito yung ginagamit talaga ng
// AllOrdersPage.jsx (ORDER_STATUSES filter pills + nextStatus map),
// kaya dito rin natin itinugma.
const ALLOWED_STATUSES = ['Pending Verification', 'Confirmed', 'Ready', 'Completed', 'Cancelled'];

// Same priority rule gaya ng ginagamit sa onlineOrdering.services.js at
// pos.service.js (getStockLimitField) — kailangan itong i-tugma dito dahil
// ITO ang dinadaanan kapag ang order status ay in-i-update mula sa ADMIN
// "All Orders" page, hiwalay sa customer-facing na completeOrderAndDeductStock
// at sa POS pickup confirmation.
const getStockLimitField = (product) => {
  const hasDailyLimit = product?.daily_limit !== null
    && product?.daily_limit !== undefined
    && Number(product.daily_limit) > 0;
  return hasDailyLimit ? 'daily_limit' : 'stock_quantity';
};

const PAYMENT_PROOF_BUCKET = 'payment-assets';
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isEmptySlipValue = (field, value) =>
  ['Multi-image', 'Multi-select'].includes(field.type)
    ? !Array.isArray(value) || value.length === 0
    : value === null || value === undefined || String(value).trim() === '';

const matchesPriceOptions = (combo, selected) => (
  isPlainObject(combo)
  && isPlainObject(selected)
  && Object.keys(combo).length === Object.keys(selected).length
  && Object.entries(combo).every(([key, value]) => selected[key] === value)
);

// Ang nakaimbak sa DB ay pwedeng (a) bucket-relative path, o (b) buong
// Supabase URL. Kapag URL, kunin din ang BUCKET mula rito — dati ay
// laging ipinapalagay na 'payment-assets', kaya "Object not found" kapag
// ibang bucket ang pinag-upload-an.
const parseStoredProofValue = (value) => {
  if (!value) return null;

  const rawValue = String(value).trim();
  if (!rawValue) return null;

  try {
    const parsedUrl = new URL(rawValue);
    const match = parsedUrl.pathname.match(
      /\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/]+)\/(.+)$/
    );
    if (match) {
      return { bucket: match[1], path: decodeURIComponent(match[2]) };
    }
  } catch {
    // The database normally stores a bucket-relative path, not a URL.
  }

  let path = rawValue.replace(/^\/+/, '').split('?')[0];
  // Kung may nakadikit na bucket name sa unahan (hal. "payment-assets/proof_of_transaction/x.png")
  if (path.startsWith(`${PAYMENT_PROOF_BUCKET}/`)) {
    path = path.slice(PAYMENT_PROOF_BUCKET.length + 1);
  }
  return { bucket: null, path };
};

const getStoredPaymentProofPath = (order) => {
  const candidates = [
    parseStoredProofValue(order?.proof_of_payment_path),
    parseStoredProofValue(order?.proof_of_payment_url),
  ].filter((candidate, index, all) => (
    candidate?.path
    && all.findIndex((item) => item.path === candidate.path && item.bucket === candidate.bucket) === index
  ));

  const candidate = candidates.find(({ bucket }) => !bucket || bucket === PAYMENT_PROOF_BUCKET);
  const path = candidate?.path;

  if (!path || !path.startsWith('proof_of_transaction/') || path.includes('..')) {
    return null;
  }

  return path;
};

const OrdersService = {
  /**
   * Kunin lahat ng orders KASAMA ang customer info at order items —
   * ginagamit ito ng "All Orders" admin page (table + search + modal).
   */
  async getAllOrders() {
    const orders = await OrdersModel.findAllWithDetails();
    return orders || [];
  },

  /**
   * Kunin ang isang order kasama ang customer info at order items.
   */
  async getOrderById(id) {
    if (!id) {
      const err = new Error('Order id is required');
      err.status = 400;
      throw err;
    }
    const order = await OrdersModel.findById(id);
    if (!order) {
      const err = new Error('Order not found');
      err.status = 404;
      throw err;
    }
    return order;
  },

  async getTransactionCorrections(id) {
    const order = await OrdersModel.findById(id);
    if (!order) {
      const err = new Error('Order not found');
      err.status = 404;
      throw err;
    }
    return TransactionCorrectionModel.findByOrderId(id);
  },

  async correctTransaction(id, {
    reason,
    items,
    amount_received: amountReceived,
    payment_schedule: paymentSchedule,
  }, actorId) {
    if (!id || !actorId) {
      const err = new Error('Order and admin identifiers are required.');
      err.status = 400;
      throw err;
    }
    if (typeof reason !== 'string' || reason.trim().length < 5 || reason.length > 500) {
      const err = new Error('Enter a correction reason between 5 and 500 characters.');
      err.status = 400;
      throw err;
    }
    if (!Array.isArray(items) || items.length === 0 || items.length > 100) {
      const err = new Error('Submit at least one order item to correct.');
      err.status = 400;
      throw err;
    }
    const normalizedAmountReceived = Number(amountReceived);
    if (
      !Number.isFinite(normalizedAmountReceived)
      || normalizedAmountReceived < 0
      || normalizedAmountReceived > 99999999.99
      || Math.round(normalizedAmountReceived * 100) / 100 !== normalizedAmountReceived
    ) {
      const err = new Error('Amount received must be a non-negative amount with at most two decimal places.');
      err.status = 400;
      throw err;
    }

    const order = await OrdersModel.findById(id);
    if (!order) {
      const err = new Error('Order not found.');
      err.status = 404;
      throw err;
    }

    const normalizedPaymentSchedule = paymentSchedule
      || order.payment_schedule
      || (order.order_type === 'Pre-Order' && order.payment_type === 'deposit'
        ? 'half_now_half_pickup'
        : 'pay_now');
    if (!['pay_now', 'pay_at_pickup', 'half_now_half_pickup'].includes(normalizedPaymentSchedule)
      || (order.order_type !== 'Pre-Order' && normalizedPaymentSchedule !== 'pay_now')) {
      const err = new Error('Choose a valid payment schedule for this order.');
      err.status = 400;
      throw err;
    }

    const normalizedItems = items.map((item) => {
      const quantity = Number(item?.quantity);
      const hasExistingId = typeof item?.id === 'string';
      const productId = item?.product_id;
      const slipDetails = item?.order_slip_details ?? {};
      const specialInstructions = item?.special_instructions ?? '';
      const referenceUrl = item?.customer_reference_url ?? '';
      const selectedPriceOptions = item?.selected_price_options ?? null;
      if (
        (hasExistingId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.id))
        || (!hasExistingId && (
          typeof productId !== 'string'
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(productId)
        ))
        || !Number.isInteger(quantity)
        || quantity < 1
        || quantity > 1000000
        || !isPlainObject(slipDetails)
        || Buffer.byteLength(JSON.stringify(slipDetails), 'utf8') > 20000
        || typeof specialInstructions !== 'string'
        || specialInstructions.length > 5000
        || typeof referenceUrl !== 'string'
        || referenceUrl.length > 2048
        || (referenceUrl !== '' && !/^https?:\/\//i.test(referenceUrl))
        || (selectedPriceOptions !== null && !isPlainObject(selectedPriceOptions))
      ) {
        const err = new Error('Each item needs a valid quantity and valid correction details.');
        err.status = 400;
        throw err;
      }
      return {
        ...(hasExistingId ? { id: item.id.toLowerCase() } : { product_id: productId.toLowerCase() }),
        quantity,
        order_slip_details: slipDetails,
        special_instructions: specialInstructions,
        customer_reference_url: referenceUrl,
        ...(hasExistingId ? {} : { selected_price_options: selectedPriceOptions }),
      };
    });

    const existingIds = normalizedItems.filter(item => item.id).map(item => item.id);
    const newProductIds = normalizedItems.filter(item => item.product_id).map(item => item.product_id);
    if (
      new Set(existingIds).size !== existingIds.length
      || new Set(newProductIds).size !== newProductIds.length
    ) {
      const err = new Error('Each existing item and added product may only appear once.');
      err.status = 400;
      throw err;
    }

    if (newProductIds.length) {
      const { data: products, error: productsError } = await supabase
        .from('products')
        .select('id, category, is_archived, order_type, pricing_mode, price_matrix, order_slip_fields')
        .in('id', newProductIds);
      if (productsError) throw productsError;

      const productById = new Map((products || []).map(product => [product.id, product]));
      const addedItemsByProductId = new Map(
        normalizedItems.filter(item => item.product_id).map(item => [item.product_id, item])
      );
      const orderType = order.order_type;
      const eligibleOrderType = orderType === 'Buy Now' ? 'Pick-up Today' : 'Pre-order';
      const formulaByProductId = orderType === 'Pre-Order'
        ? await RecipeModel.findFormulaStatusByProductIds(newProductIds)
        : new Map();
      const unavailableProduct = newProductIds.some(productId => {
        const product = productById.get(productId);
        return !product
          || product.is_archived
          || product.category === 'Package'
          || !['Both', eligibleOrderType].includes(product.order_type)
          || (
            product.pricing_mode === 'variable'
            && !product.price_matrix?.some(entry => matchesPriceOptions(
              entry.combo,
              addedItemsByProductId.get(productId)?.selected_price_options
            ))
          )
          || (
            orderType === 'Pre-Order'
            && product.category !== 'Celebration Material'
            && formulaByProductId.get(productId)?.has_production_formula !== true
          );
      });
      if (unavailableProduct) {
        const err = new Error('One or more added products are unavailable for this order type.');
        err.status = 400;
        throw err;
      }

      const missingRequiredSlip = newProductIds.some(productId => {
        const product = productById.get(productId);
        const item = addedItemsByProductId.get(productId);
        return (product?.order_slip_fields || []).some(field => {
          const optional = field.optional === true || field.isOptional === true || field.required === false;
          return !optional && isEmptySlipValue(field, item.order_slip_details[field.label]);
        });
      });
      if (missingRequiredSlip) {
        const err = new Error('Complete the required order slip fields for each added product.');
        err.status = 400;
        throw err;
      }
    }

    const { data, error } = await supabase.rpc('correct_order_transaction', {
      p_order_id: id,
      p_actor_id: actorId,
      p_reason: reason.trim(),
      p_items: normalizedItems,
      p_amount_paid: normalizedAmountReceived,
      p_payment_schedule: normalizedPaymentSchedule,
    });

    if (error) {
      const err = new Error(error.message || 'Failed to correct transaction.');
      err.status = error.code === 'P0002' ? 404 : 400;
      throw err;
    }

    emitRealtimeChange({ table: 'orders', event: 'UPDATE', recordId: id });
    return data;
  },

  async getPaymentProof(id) {
    if (!id) {
      const error = new Error('Order id is required');
      error.status = 400;
      throw error;
    }

    const order = await OrdersModel.findById(id);
    if (!order) {
      const error = new Error('Order not found');
      error.status = 404;
      throw error;
    }

    const path = getStoredPaymentProofPath(order);
    if (!path) {
      const error = new Error('Payment proof is unavailable');
      error.status = 404;
      throw error;
    }

    const { data } = supabase.storage
      .from(PAYMENT_PROOF_BUCKET)
      .getPublicUrl(path);
    const publicUrl = data?.publicUrl;

    if (!publicUrl) {
      console.error('[PAYMENT PROOF] Failed to create public URL', {
        orderId: id,
        bucket: PAYMENT_PROOF_BUCKET,
        path,
      });
      const storageError = new Error('Payment proof URL could not be created');
      storageError.status = 404;
      throw storageError;
    }

    const response = await fetch(publicUrl);
    if (!response.ok) {
      const storageError = new Error(`Payment proof fetch failed with status ${response.status}`);
      storageError.status = response.status === 404 ? 404 : 502;
      throw storageError;
    }

    const body = Buffer.from(await response.arrayBuffer());
    return {
      body,
      contentType: response.headers.get('content-type') || 'application/octet-stream',
      etag: `"${crypto.createHash('sha256').update(body).digest('hex')}"`,
    };
  },

  async getPendingCelebrationMaterialRestock() {
    const [orders, productsResult, materialsResult] = await Promise.all([
      OrdersModel.findConfirmedPreOrdersWithItems(),
      ProductModel.findAll({ activeOnly: false }),
      MaterialModel.findAll(),
    ]);

    const productsById = new Map((productsResult.data || []).map(product => [product.id, product]));
    const materialsByProductId = new Map(
      (materialsResult.data || [])
        .filter(material => material.product_id)
        .map(material => [material.product_id, material])
    );
    const requestedByMaterialId = new Map();

    for (const order of orders || []) {
      for (const item of order.order_items || []) {
        if (item.bundle_id) continue;

        const product = productsById.get(item.product_id);
        const material = materialsByProductId.get(item.product_id);
        if (product?.category !== 'Celebration Material' || !material) continue;

        requestedByMaterialId.set(
          material.id,
          (requestedByMaterialId.get(material.id) || 0) + Number(item.quantity || 0)
        );
      }
    }

    return [...requestedByMaterialId.entries()]
      .map(([materialId, requested]) => {
        const material = (materialsResult.data || []).find(item => item.id === materialId);
        const neededToRestock = Math.max(0, requested - Number(material?.stock_quantity || 0));
        return {
          id: materialId,
          name: material?.name,
          unit: material?.unit,
          neededToRestock,
        };
      })
      .filter(item => item.neededToRestock > 0)
      .sort((a, b) => a.name.localeCompare(b.name));
  },

  /**
   * I-validate at i-update ang status ng order.
   * Tumatanggap ng UUID (id) — pwede ring gumawa ng version na by order_number
   * kung ito ang gagamitin sa frontend (see updateStatusByOrderNumber sa model).
   */
  async changeOrderStatus(id, status, { productionCompleted = false } = {}) {
    if (!id) {
      const err = new Error('Order id is required');
      err.status = 400;
      throw err;
    }
    if (!status || !ALLOWED_STATUSES.includes(status)) {
      const err = new Error(
        `Invalid status. Allowed values: ${ALLOWED_STATUSES.join(', ')}`
      );
      err.status = 400;
      throw err;
    }

    // Kinukuha ONCE bago mag-branch sa status para available sa LAHAT ng
    // gumagamit nito sa ibaba (iwas "existingOrder is not defined" at iwas
    // duplicate na declaration/DB call).
    const existingOrder = await OrdersModel.findById(id);
    if (!existingOrder) {
      const err = new Error('Order not found');
      err.status = 404;
      throw err;
    }
    if (status === 'Ready' && existingOrder.order_type === 'Pre-Order' && !productionCompleted) {
      const err = new Error('Pre-Orders can only be marked Ready after production is recorded.');
      err.status = 409;
      throw err;
    }
    if (existingOrder.status === 'Pending Verification' && status !== 'Pending Verification' && status !== 'Cancelled') {
      const err = new Error('Pending payment must be accepted or rejected before fulfillment.');
      err.status = 409;
      throw err;
    }

    // Idempotency guard: kung "Completed" na ang order BAGO pa man ito
    // i-update ulit (hal. na-double click ang status dropdown, o nag-scan
    // nang dalawang beses ang QrScanner), huwag nang ulitin ang balance
    // settlement at stock deduction — hahantong lang ito sa DALAWANG BESES
    // na pagbawas ng stock (at posibleng maling amount_paid).
    if (status === 'Completed' && existingOrder.status === 'Completed') {
      return existingOrder;
    }

    if (status === 'Completed' && existingOrder.checkout_reservation_id) {
      await CheckoutReservationModel.commit(existingOrder.checkout_reservation_id);
    }

    const updated = await OrdersModel.updateStatus(id, status);
    let finalOrder = updated;

    if (status === 'Cancelled' && updated.checkout_reservation_id) {
      await CheckoutReservationModel.release(updated.checkout_reservation_id);
    }

    if (status === 'Ready' && existingOrder.status !== 'Ready' && updated.order_type === 'Pre-Order') {
      const items = await OrderItemsModel.findByOrderId(id);

      for (const item of items || []) {
        if (item.bundle_id) continue;
        const product = await ProductModel.findById(item.product_id);
        if (product?.category !== 'Celebration Material') continue;

        const materialResult = await MaterialModel.findByProductId(item.product_id);
        if (materialResult.error) throw materialResult.error;
        if (materialResult.data) {
          await MaterialModel.deductById(materialResult.data.id, item.quantity);
        }
      }
    }

    // --- DEDUCTION + BALANCE SETTLEMENT LOGIC KAPAG NAGING 'Completed' ---
    if (status === 'Completed') {
      // Settle any outstanding deposit balance — same rule as
      // onlineOrdering.service.js#completeOrderAndDeductStock at
      // pos.service.js#confirmPosOrderPickup/#createPosOrder. Kapag
      // "Completed" ang isang deposit order dito sa admin "All Orders"
      // page, dapat itong mag-reflect ng buong grand_total bilang
      // amount_paid (0 na ang balance) — natanggap na sa pickup ang
      // natitirang bayad.
      if (Number(updated.balance) > 0) {
        try {
          finalOrder = await OrdersModel.updatePayment(id, {
            amount_paid: updated.grand_total,
            balance: 0,
            // Dapat ding ma-update ang payment_type papuntang 'full' para
            // hindi manatiling "Deposit: ₱X" sa Orders.jsx admin page.
            payment_type: 'full',
          });
          console.log(`[ADMIN SERVICE] Settled balance for order ${id}. amount_paid is now:`, finalOrder.amount_paid);
        } catch (settleError) {
          console.error(`[ADMIN SERVICE] Error settling balance for order ${id}:`, settleError);
        }
      }

      try {
        const items = await OrderItemsModel.findByOrderId(id);

        if (items && items.length > 0 && !(updated.order_type === 'Buy Now' && updated.checkout_reservation_id)) {
          for (const item of items) {
            if (!item.product_id) continue;

            const product = await ProductModel.findById(item.product_id);

            const materialResult = await MaterialModel.findByProductId(item.product_id);
            if (materialResult.error) throw materialResult.error;
            if (materialResult.data) {
              if (updated.order_type === 'Pre-Order' && existingOrder.status === 'Ready' && !item.bundle_id) continue;
              await MaterialModel.deductById(materialResult.data.id, item.quantity);
              console.log(`[ADMIN SERVICE] Deducted ${item.quantity} from ${materialResult.data.name}'s celebration material stock.`);
              continue;
            }

            if (product) {
              const limitField = getStockLimitField(product);
              // daily_limit is a per-pickup-date Pre-Order capacity, not
              // physical stock; keep it unchanged when an order is completed.
              if (updated.order_type === 'Pre-Order' && limitField === 'daily_limit') continue;
              const currentValue = Number(product[limitField]) || 0;
              const newValue = Math.max(0, currentValue - item.quantity);
              await ProductModel.update(item.product_id, { [limitField]: newValue });
              console.log(`[ADMIN SERVICE] Deducted ${item.quantity} from ${product.name}'s ${limitField}. New value: ${newValue}`);
            }
          }
        }
      } catch (err) {
        console.error(`[ADMIN SERVICE] Error deducting stock for order ${id}:`, err);
      }
    }
    // --------------------------------------------------------

    emitRealtimeChange({ table: 'orders', event: 'UPDATE', recordId: finalOrder?.id || id });
    return finalOrder;
  },

  async verifyPayment(id, accepted, adminId) {
    const order = await OrdersModel.findById(id);
    if (!order) {
      const err = new Error('Order not found');
      err.status = 404;
      throw err;
    }
    if (order.status !== 'Pending Verification') {
      return null;
    }
    // Update the payment record first. Stock reservation cleanup is
    // secondary and must never prevent payment verification from completing.
    const directOrder = await OrdersModel.updatePaymentVerification(
      id,
      accepted ? 'Accepted' : 'Rejected',
      adminId
    );
    if (!directOrder) return null;

    if (order.checkout_reservation_id) {
      try {
        await (accepted
          ? CheckoutReservationModel.commit(order.checkout_reservation_id)
          : CheckoutReservationModel.release(order.checkout_reservation_id));
      } catch (reservationError) {
        console.warn(
          '[PAYMENT VERIFY] Payment updated but reservation cleanup failed:',
          reservationError?.message || reservationError
        );
      }
    }
    const updated = await OrdersModel.findById(id);
    emitRealtimeChange({ table: 'orders', event: 'UPDATE', recordId: id });
    return updated;
  },
};

export { OrdersService, ALLOWED_STATUSES };
