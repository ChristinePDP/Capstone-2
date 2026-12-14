import { randomUUID } from 'crypto';
import { ProductModel } from '../model/product.model.js';
import { RecipeModel } from '../model/recipe.model.js';
import { OrderItemsModel } from '../model/orderItems.model.js';
import { OrdersModel } from '../model/orders.model.js';
import { CustomersModel } from '../model/customers.model.js';
import { CheckoutReservationModel } from '../model/checkoutReservation.model.js';
import { MaterialModel } from '../model/material.model.js';
import { createOrderError } from '../utils/orderError.js';
import { emitRealtimeChange } from './realtime.service.js';
// Same bundle-exploding / order-slip-resolving logic na ginagamit ng Online
// Ordering (resolveBundleLineItem + resolveProductLineItem, na parehong
// naka-wrap sa resolveOrderItems). Ito ang gumagawa ng maayos na product_id
// rows (kasama ang unit price allocation) mula sa isang bundle cart item, at
// nagpapasa rin ng order_slip_details / selected_price_options / customer_reference_url
// papunta sa bawat resolved row — dating wala nito ang POS, kaya nawawala
// ang order slip answers pagdating sa DB.
import {
  resolveOrderItems,
  reserveResolvedCheckoutItems,
  validateCelebrationMaterialAvailability,
  validateProductionFormulaAvailability,
  validatePreOrderPickupDate,
} from './onlineOrdering.service.js';

// BAGO: ginagamit para gumawa ng token na naka-encode sa QR ng e-receipt.
// Ito ang isu-scan ng owner sa pickup counter para i-verify/complete ang order.
// PALITAN ang RECEIPT_TOKEN_SECRET sa .env mo ng sarili mong secret string.
const RECEIPT_SECRET = process.env.RECEIPT_TOKEN_SECRET || 'change_this_secret_in_env';

function makeReceiptToken(orderId) {
  return Buffer.from(`${orderId}${RECEIPT_SECRET}`).toString('base64');
}

async function cleanupFailedPosOrder(orderId, customerId, deleteCustomer = true) {
  try {
    await OrderItemsModel.deleteByOrderId(orderId);
  } catch (cleanupError) {
    console.error('[POS SERVICE] Failed to remove incomplete order items:', cleanupError?.stack || cleanupError);
  }

  try {
    await OrdersModel.deleteById(orderId);
  } catch (cleanupError) {
    console.error('[POS SERVICE] Failed to remove incomplete order:', cleanupError?.stack || cleanupError);
  }

  if (deleteCustomer) {
    try {
      await CustomersModel.deleteById(customerId);
    } catch (cleanupError) {
      console.error('[POS SERVICE] Failed to remove incomplete order customer:', cleanupError?.stack || cleanupError);
    }
  }
}

// Same priority rule gaya ng ginagamit sa onlineOrdering.services.js at
// orders.service.js: kung may laman (di null, > 0) ang `daily_limit`, ITO
// ang babasahin/babawasan (Pre-order "slots"); kung wala, sa
// `stock_quantity` (Pick-up Today na produced stock). Ang daily_limit ay
// capacity bawat pickup date at sinusuri kapag alam na ang petsa.
const getStockLimitField = (product) => {
  const hasDailyLimit = product?.daily_limit !== null
    && product?.daily_limit !== undefined
    && Number(product.daily_limit) > 0;
  return hasDailyLimit ? 'daily_limit' : 'stock_quantity';
};

// I-deduct ang stock ng IISANG product/material — hiwalay na function
// (recursive) para magamit din ito paulit-ulit sa bawat COMPONENT ng isang
// "Package" product sa ibaba, hindi lang sa top-level na order item mismo.
//
// BAGO: kung "Package" ang product (may naka-link na component products,
// hal. cake + cupcake + tarp — itinakda sa Product Management > Add/Edit
// Product > Package Contents), HUWAG bawasan ang sarili nitong
// stock_quantity/daily_limit — sa halip, ibawas ang order quantity sa
// BAWAT component nito (pinarami sa quantity ng component sa loob ng
// package). Dito naaayos ang audit trail: ang aktwal na nababawasan ay ang
// stock ng mismong cake/cupcake/tarp, hindi lang ang "wrapper" package.
async function deductSingleProductStock(productId, quantity, orderType = 'Buy Now') {
  if (!productId || Number(quantity) <= 0) return;

  const materialResult = await MaterialModel.findByProductId(productId);
  if (materialResult.error) throw materialResult.error;
  if (materialResult.data) {
    await MaterialModel.deductById(materialResult.data.id, quantity);
    return;
  }

  const product = await ProductModel.findById(productId);
  if (!product) return;

  if (product.category === 'Package' && Array.isArray(product.package_items) && product.package_items.length > 0) {
    for (const component of product.package_items) {
      const componentQty = Number(component.quantity || 0) * Number(quantity);
      await deductSingleProductStock(component.product_id, componentQty, orderType);
    }
    return;
  }

  const limitField = getStockLimitField(product);
  // Ang `daily_limit` ay capacity per pickup date para sa Pre-Order, hindi
  // physical stock na dapat permanenteng lumiit pagkumpleto ng order.
  if (orderType === 'Pre-Order' && limitField === 'daily_limit') return;
  const currentValue = Number(product[limitField]) || 0;
  const newValue = Math.max(0, currentValue - Number(quantity));
  await ProductModel.update(productId, { [limitField]: newValue });
}

// I-deduct ang stock ng bawat item ng isang order. Ginagamit ito ng
// createPosOrder (kapag Buy Now, fully paid, walk-out agad) at ng
// confirmPosOrderPickup (kapag na-scan ang e-receipt QR sa pickup counter)
// — pareho itong "completion" moments, kaya dapat parehong logic ang
// tumatakbo.
async function deductStockForOrderItems(items, orderType = 'Buy Now') {
  for (const item of items) {
    if (!item.product_id) continue;
    try {
      await deductSingleProductStock(item.product_id, item.quantity, orderType);
    } catch (err) {
      console.error(`[POS SERVICE] Error updating stock for product ${item.product_id}:`, err);
    }
  }
}

export const getPosProducts = async (filters = {}) => {
  try {
    const result = await ProductModel.findAll(filters);
    const products = Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : [];
    const formulaByProductId = await RecipeModel.findFormulaStatusByProductIds(
      products.map(product => product.id)
    );
    const orderableProducts = products.filter(product =>
      product.category === 'Celebration Material'
        || formulaByProductId.get(product.id)?.has_production_formula === true
    );
    
    const itemsResult = await OrderItemsModel.getPendingItems();
    const pendingItems = Array.isArray(itemsResult?.data) ? itemsResult.data : Array.isArray(itemsResult) ? itemsResult : [];
    const materialsResult = await MaterialModel.findAll();
    if (materialsResult.error) throw materialsResult.error;
    const materialByProductId = new Map(
      (materialsResult.data || [])
        .filter(material => material.product_id)
        .map(material => [material.product_id, material])
    );

    const reservedBuyNowMap = {};
    pendingItems.forEach(item => {
      if (item.orders?.order_type === 'Pre-Order') return;
      reservedBuyNowMap[item.product_id] = (reservedBuyNowMap[item.product_id] || 0) + Number(item.quantity || 0);
    });

    return orderableProducts.map(p => {
      const celebrationMaterial = materialByProductId.get(p.id);
      const limitField = getStockLimitField(p);
      const physicalStock = celebrationMaterial
        ? Number(celebrationMaterial.stock_quantity) || 0
        : Number(p.stock_quantity) || 0;
      // PRE-ORDER RULE (parehas sa onlineOrdering service): ang Pre-Order ay GALING
      // LANG sa pre-order limit (daily_limit), hindi sa stock_quantity. Walang
      // pre-order limit (null / blangko / 0) = SARADO ang Pre-Order, kahit may stock.
      const preOrderCapacity = limitField === 'daily_limit'
        ? Number(p.daily_limit) || 0
        : 0;
      return {
        ...p,
        stock: physicalStock,
        stock_quantity: physicalStock,
        is_celebration_material: Boolean(celebrationMaterial),
        celebration_material_id: celebrationMaterial?.id || null,
        stock_basis_field: limitField,
        available_stock: Math.max(0, physicalStock - (reservedBuyNowMap[p.id] || 0)),
        buy_now_available_stock: Math.max(0, physicalStock - (reservedBuyNowMap[p.id] || 0)),
        // Walang napiling pickup date sa POS menu; i-validate ang finite limit
        // kapag may pickup date. A zero daily_limit means unlimited.
        pre_order_available_stock: preOrderCapacity,
        pre_order_unlimited: limitField !== 'daily_limit' || Number(p.daily_limit) <= 0,
      };
    });
  } catch (error) {
    throw new Error(`Fetch POS Products Error: ${error.message}`);
  }
};

// Ang "ngayon" ng shop ay laging Asia/Manila, hindi oras ng device ng cashier
// o ng server. Ginagamit para sa pickup date/time ng Buy Now.
const getManilaNow = () => {
  const now = new Date();
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(now); // YYYY-MM-DD
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(now); // HH:MM
  return { date, time };
};

export const createPosOrder = async (payload) => {
  const fulfillmentTypes = [...new Set((payload.items || []).map(item => item.fulfillmentType || item.orderType || payload.orderType))];
  if (fulfillmentTypes.length > 1) {
    const transactionGroupId = payload.transactionGroupId || payload.checkoutReservationId || randomUUID();
    const existing = await OrdersModel.findByTransactionGroupId(transactionGroupId);
    const createdByType = new Map((existing || []).map(order => [order.order_type, { ...order, receiptToken: makeReceiptToken(order.id) }]));
    const existingIds = new Set((existing || []).map(order => order.id));
    const createdThisAttempt = [];
    let sharedCustomerId = existing?.[0]?.customer_id || payload.customerId || null;
    try {
      // Gumawa muna ng Pre-Order at huwag munang gumawa ng Buy Now.
      // Kapag nabigo ang isa sa dalawang group, walang Buy Now inventory
      // commit na kailangang i-reverse.
      for (const type of ['Pre-Order', 'Buy Now']) {
        const groupItems = payload.items.filter(item => (item.fulfillmentType || item.orderType || payload.orderType) === type);
        if (!groupItems.length || createdByType.has(type)) continue;
        const child = await createPosOrder({
          ...payload,
          transactionGroupId,
          orderType: type,
          customerId: sharedCustomerId,
          checkoutReservationId: createdByType.size === 0 ? payload.checkoutReservationId : randomUUID(),
          items: groupItems,
          payment: payload.groupPayments?.[type] || payload.payment,
          pickup: type === 'Buy Now'
            ? { date: getManilaNow().date, time: '', timeEnd: '', timeSlot: '', timeLabel: 'Walk-in' }
            : payload.pickup,
        });
        if (!existingIds.has(child.id)) createdThisAttempt.push(child);
        sharedCustomerId = child.customer_id;
        createdByType.set(type, child);
      }
    } catch (error) {
      for (const child of createdThisAttempt) {
        await cleanupFailedPosOrder(child.id, child.customer_id, false);
        if (child.checkout_reservation_id) {
          try {
            await CheckoutReservationModel.release(child.checkout_reservation_id);
          } catch (releaseError) {
            console.error('[POS SERVICE] Failed to release mixed-checkout reservation:', releaseError?.stack || releaseError);
          }
        }
      }
      throw error;
    }
    const orders = [...createdByType.values()].sort((a, b) => ['Buy Now', 'Pre-Order'].indexOf(a.order_type) - ['Buy Now', 'Pre-Order'].indexOf(b.order_type));
    const preOrder = orders.find(order => order.order_type === 'Pre-Order');
    const primaryOrder = preOrder || orders[0];
    return {
      transactionGroupId,
      transactionId: transactionGroupId,
      orders,
      grandTotal: orders.reduce((sum, order) => sum + Number(order.grand_total || 0), 0),
      amountPaid: orders.reduce((sum, order) => sum + Number(order.amount_paid || 0), 0),
      balance: orders.reduce((sum, order) => sum + Number(order.balance || 0), 0),
      id: primaryOrder?.id,
      order_number: primaryOrder?.order_number,
      receiptToken: primaryOrder?.receiptToken,
      orderType: 'Mixed',
      paymentType: 'mixed',
      pickup_date: preOrder?.pickup_date || primaryOrder?.pickup_date,
      pickup_time: preOrder?.pickup_time || primaryOrder?.pickup_time,
    };
  }
  // 0. I-resolve/i-validate muna ang lahat ng items (kasama ang pag-explode
  //    ng mga bundle sa kani-kanilang component products, at ang pag-map ng
  //    order_slip_details / selected_price_options / customer_reference_url)
  //    BAGO gumawa ng kahit anong row sa DB — parehong pattern gaya ng
  //    ginagamit ng Online Ordering sa createDatabaseOrder.
  let resolvedItems;
  let preorderReservationId = payload.checkoutReservationId || randomUUID();
  if (payload.checkoutReservationId) {
    const existingOrder = await OrdersModel.findByCheckoutReservationId(preorderReservationId);
    if (existingOrder) {
      return { ...existingOrder, receiptToken: makeReceiptToken(existingOrder.id) };
    }
  }
  try {
    resolvedItems = await resolveOrderItems(payload.items);
    await validateProductionFormulaAvailability(resolvedItems);
    if (payload.orderType === 'Pre-Order') {
      if (!payload.pickup?.date) throw new Error('Please select a pickup date.');
      await validatePreOrderPickupDate(resolvedItems, payload.pickup.date);
    }
    await validateCelebrationMaterialAvailability(resolvedItems, payload.orderType);
    await reserveResolvedCheckoutItems(
      preorderReservationId,
      payload.orderType,
      payload.pickup?.date || getManilaNow().date,
      resolvedItems,
      new Date(Date.now() + 10 * 60 * 1000).toISOString()
    );
  } catch (itemsError) {
    if (payload.checkoutReservationId) {
      try {
        const existingOrder = await OrdersModel.findByCheckoutReservationId(preorderReservationId);
        if (existingOrder) return { ...existingOrder, receiptToken: makeReceiptToken(existingOrder.id) };
      } catch (lookupError) {
        console.error('[POS SERVICE] Failed to check an existing order after reservation error:', lookupError?.stack || lookupError);
      }
    }
    if (preorderReservationId) {
      try { await CheckoutReservationModel.release(preorderReservationId); } catch (releaseError) {
        console.error('[POS SERVICE] Failed to release rejected pre-order reservation:', releaseError);
      }
    }
    throw createOrderError('items', itemsError);
  }

  // 1. Handle Customer Data
  const customerName = payload.customer?.name || 'Walk-in Customer';
  const customerPhone = payload.customer?.phone || '00000000000';
  
  let customerData;
  try {
    customerData = payload.customerId ? { id: payload.customerId } : await CustomersModel.create({
      name: customerName,
      phone: customerPhone,
      alt_phone: payload.customer?.altPhone || ''
    });
  } catch (err) {
    if (preorderReservationId) {
      try { await CheckoutReservationModel.release(preorderReservationId); } catch (releaseError) {
        console.error('[POS SERVICE] Failed to release reservation after order insert failure:', releaseError);
      }
    }
    throw createOrderError('customer', err);
  }

  // 2. Create the Order
  // FIX: dating basta "Buy Now" = agad na "Completed" ang status, kahit pa
  // pumili ang cashier ng "50% Deposit" (walang bumabawal dito sa UI kahit
  // Buy Now ang order type). Resulta: order na "Completed" na agad sa
  // pagkakagawa, pero may natitira pang balance na walang sinumang
  // babalikan pa para i-settle — kasi ang settlement logic ay tumatakbo
  // lang tuwing may STATUS CHANGE papuntang "Completed" (sa
  // confirmPosOrderPickup sa ibaba), hindi sa mismong paggawa ng order.
  // Kaya nananatiling frozen sa deposit lang ang amount_paid magpakailanman.
  //
  // Ngayon: "Completed" agad lang kapag Buy Now AT walang natitirang
  // balance (fully paid na talaga sa counter — walang matitira pang
  // i-settle sa hinaharap). Kung may balance pa (deposit), "Confirmed"
  // muna ito — sasettle-han lang ito pagka-confirm ng pickup (QR scan) o
  // sa Orders.jsx admin page.
  const isBuyNow = payload.orderType === 'Buy Now';
  const manilaNow = getManilaNow();
  // A POS Buy Now item is already in stock and leaves with the walk-in
  // customer at checkout, so its fulfillment is complete immediately.
  const shouldCompleteImmediately = isBuyNow;
  const orderStatus = shouldCompleteImmediately ? 'Completed' : 'Confirmed';

  // Buy Now orders leave with the walk-in customer immediately, so they must
  // always be fully paid even if an old or invalid client sends a deposit.
  const isDeposit = !isBuyNow && payload.payment?.type === '50% Deposit';
  const grandTotal = Number(payload.payment?.grandTotal) || 0;
  const amountPaid = isBuyNow
    ? grandTotal
    : (isDeposit ? Math.ceil(grandTotal / 2) : grandTotal);
  const balance = isBuyNow
    ? 0
    : Math.max(0, grandTotal - amountPaid);
  let dbPaymentType = 'full';
  if (isDeposit) {
    dbPaymentType = 'deposit'; 
  }

  const orderToInsert = {
    customer_id: customerData.id,
    order_type: payload.orderType,
    transaction_group_id: payload.transactionGroupId || null,
    source: 'walk-in', 
    status: orderStatus,
    subtotal: payload.payment?.subtotal || 0,
    
    // BAGO: Idinagdag ang additional_charge at discount (JSONB format)
    additional_charge: payload.payment?.additionalCharge || 0,
    additional_charge_details: payload.payment?.additionalChargeDetails || {},
    discount: payload.payment?.discount || {}, // Ito ay tatanggapin na bilang object dahil ginawa nating JSONB sa database
    
    grand_total: grandTotal,
    payment_type: dbPaymentType, 
    payment_schedule: isDeposit ? 'half_now_half_pickup' : 'pay_now',
    amount_paid: amountPaid,
    balance,
    // FIX: Buy Now = kukunin ngayon, kaya ang SERVER (Asia/Manila) ang
    // nagde-decide ng pickup_date — hindi na pinagkakatiwalaan ang petsa
    // galing sa frontend (pwedeng stale ang form o mali ang oras ng device).
    // Pre-Order: galing pa rin sa pinili ng cashier.
    pickup_date: isBuyNow ? manilaNow.date : (payload.pickup?.date || null),
    // `payload.pickup.time` is a clean "HH:MM" start time (from the selected
    // slot). Walk-in Buy Now (walang piniling slot) = oras ng mismong order,
    // para hindi blangko at hindi kailangang pumasok sa 8AM-5PM na slots.
    pickup_time: payload.pickup?.time || (isBuyNow ? manilaNow.time : null),
    pickup_time_end: payload.pickup?.timeEnd || null,
    checkout_reservation_id: preorderReservationId,

    // OPTIONAL: if you add a `pickup_time_slot` text column to `orders`, uncomment
    // the line below to preserve the full slot range (e.g. "08:00-10:00") instead
    // of just the start time. Leave commented out until the column exists, or the
    // insert will fail.
    // pickup_time_slot: payload.pickup?.timeSlot || null,
  };

  let newOrder;
  try {
    newOrder = await OrdersModel.create([orderToInsert]);
  } catch (err) {
    if (preorderReservationId) {
      try {
        const existingOrder = await OrdersModel.findByCheckoutReservationId(preorderReservationId);
        if (existingOrder) {
          try { await CustomersModel.deleteById(customerData.id); } catch (cleanupError) {
            console.error('[POS SERVICE] Failed to remove duplicate retry customer:', cleanupError?.stack || cleanupError);
          }
          return { ...existingOrder, receiptToken: makeReceiptToken(existingOrder.id) };
        }
      } catch (lookupError) {
        console.error('[POS SERVICE] Failed to check an existing order after insert error:', lookupError?.stack || lookupError);
      }
      try { await CheckoutReservationModel.release(preorderReservationId); } catch (releaseError) {
        console.error('[POS SERVICE] Failed to release reservation after order creation failure:', releaseError);
      }
    }
    try {
      await CustomersModel.deleteById(customerData.id);
    } catch (cleanupError) {
      console.error('[POS SERVICE] Failed to remove customer after order creation failure:', cleanupError?.stack || cleanupError);
    }
    throw createOrderError('order', err);
  }

  // 3. Insert Order Items
  // Ginagamit na ang resolvedItems (galing sa resolveOrderItems) sa halip
  // ng basta pag-map sa payload.items — dati'y nawawala ang order_slip_details,
  // selected_price_options, customer_reference_url pati na ang bundle
  // components (walang product_id kapag bundle dati, kaya hindi na-iinsert
  // nang tama). Bawat resolved row ay may kumpletong product_id na, kaya
  // gumagana rin ang stock deduction sa Step 4 sa ibaba.
  //
  // FIX: idinagdag ang `special_instructions` override dito, kinukuha mula
  // sa BAGONG order-level na "Special Instructions" field sa Order Summary
  // (`payload.specialInstructions`) — kapareho ng ginagawa na ng Online
  // Ordering (`createDatabaseOrder`). Isang beses na lang ito para sa BUONG
  // order (hindi na per-product default field), kaya parehong laman ito sa
  // lahat ng exploded rows ng order na iyon.
  const itemsToInsert = resolvedItems.map(item => ({
    ...item,
    order_id: newOrder.id,
    special_instructions: payload.specialInstructions || '',
  }));

  try {
    await OrderItemsModel.createMany(itemsToInsert);
  } catch (err) {
    await cleanupFailedPosOrder(newOrder.id, customerData.id, !payload.customerId);
    if (preorderReservationId) {
      try { await CheckoutReservationModel.release(preorderReservationId); } catch (releaseError) {
        console.error('[POS SERVICE] Failed to release reservation after item insert failure:', releaseError);
      }
    }
    throw createOrderError('items', err);
  }

  if (preorderReservationId) {
    try {
      await CheckoutReservationModel.link(preorderReservationId, newOrder.id);
    } catch (err) {
      console.error('[POS SERVICE] Failed to link the checkout reservation:', err?.stack || err);
      await cleanupFailedPosOrder(newOrder.id, customerData.id, !payload.customerId);
      try { await CheckoutReservationModel.release(preorderReservationId); } catch (releaseError) {
        console.error('[POS SERVICE] Failed to release reservation after link failure:', releaseError?.stack || releaseError);
      }
      throw createOrderError('order', err);
    }
  }

  // 4. Stock Deduction Logic
  // FIX: kasabay ng ayos sa itaas — sumasalamin na rin dito ang
  // `shouldCompleteImmediately` (hindi na basta `isBuyNow`), para hindi
  // agad mabawasan ang stock ng isang Buy Now order na may natitira pang
  // balance (deposit). Ang order na iyon ay ide-deduct na lang pagdating
  // ng aktwal na completion (confirmPosOrderPickup / Orders.jsx).
  if (shouldCompleteImmediately) {
    try {
      await CheckoutReservationModel.commit(preorderReservationId);
    } catch (err) {
      await cleanupFailedPosOrder(newOrder.id, customerData.id, !payload.customerId);
      try { await CheckoutReservationModel.release(preorderReservationId); } catch (releaseError) {
        console.error('[POS SERVICE] Failed to release reservation after commit failure:', releaseError?.stack || releaseError);
      }
      throw createOrderError('order', err);
    }
  }

  emitRealtimeChange({ table: 'orders', event: 'INSERT', recordId: newOrder.id });

  // BAGO: idinagdag ang receiptToken sa response. Ginagamit ito ng frontend
  // (PosCart.jsx -> PosEReceipt) para lagyan ng laman ang confirm QR sa e-receipt.
  return {
    ...newOrder,
    receiptToken: makeReceiptToken(newOrder.id),
  };
};

// Para sa "confirm at pickup" scanner sa pickup counter — isu-scan ng owner
// ang QR mula sa e-receipt (Pre-Order man o naka-iskedyul na Buy Now) para
// i-verify at i-Complete ang order.
export const confirmPosOrderPickup = async (orderId, token) => {
  if (token !== makeReceiptToken(orderId)) {
    throw new Error('Invalid confirmation code');
  }
  const order = await OrdersModel.findById(orderId);
  if (!order) throw new Error('Order not found');
  // FIX (idempotency guard): kung na-scan na dati ang parehong QR (na-double
  // scan, o na-Complete na dati via Orders.jsx admin page), huwag nang
  // ulitin ang settlement/deduction sa ibaba.
  if (order.status === 'Completed') throw new Error('Order already marked as completed');

  if (order.checkout_reservation_id) {
    await CheckoutReservationModel.commit(order.checkout_reservation_id);
  }

  // FIX: walang generic `update()` sa OrdersModel — `updateStatus(id, status)`
  // lang ang meron, kaya ito ang tamang gamitin dito.
  let updatedOrder = await OrdersModel.updateStatus(orderId, 'Completed');

  // Settle any outstanding balance — same rule as the online-ordering
  // completion flow: a POS deposit order (e.g. 50% paid at order time, the
  // remainder collected in cash/GCash at pickup) should show as fully paid
  // once the order is marked Completed, instead of permanently logging as
  // only the original deposit amount.
  if (Number(updatedOrder.balance) > 0) {
    try {
      updatedOrder = await OrdersModel.updatePayment(orderId, {
        amount_paid: updatedOrder.grand_total,
        balance: 0,
        // FIX: dapat din ma-update ang payment_type papuntang 'full' —
        // dati'y amount_paid/balance lang ang na-a-update.
        payment_type: 'full',
      });
    } catch (settleError) {
      console.error('[POS SERVICE] Error settling balance on pickup confirmation:', settleError);
    }
  }

  // Deduct stock now that pickup is confirmed — this order was created as
  // "Confirmed" (not yet deducted) precisely so this is the single moment
  // that actually removes it from inventory.
  try {
    const items = await OrderItemsModel.findByOrderId(orderId);
    if (items && items.length > 0) {
      if (!(order.order_type === 'Buy Now' && order.checkout_reservation_id)) {
        await deductStockForOrderItems(items, order.order_type);
      }
    }
  } catch (itemsError) {
    console.error('[POS SERVICE] Error fetching items to deduct stock on pickup confirmation:', itemsError);
  }

  emitRealtimeChange({ table: 'orders', event: 'UPDATE', recordId: orderId });
  emitRealtimeChange({ table: 'products', event: 'UPDATE' });
  emitRealtimeChange({ table: 'celebration_materials', event: 'UPDATE' });
  return updatedOrder;
};
