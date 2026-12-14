-- Apply after migration_order_to_orderitems.sql, product_archive.sql,
-- inventory_item_id_links.sql, preorder_capacity_reservations.sql, and
-- atomic_inventory_reservations.sql.
CREATE TABLE IF NOT EXISTS public.transaction_corrections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  actor_id uuid REFERENCES public.admins(id) ON DELETE SET NULL,
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 5 AND 500),
  original_snapshot jsonb NOT NULL,
  corrected_snapshot jsonb NOT NULL,
  refund_amount numeric(10, 2) NOT NULL DEFAULT 0 CHECK (refund_amount >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.transaction_corrections
  ADD COLUMN IF NOT EXISTS refund_amount numeric(10, 2) NOT NULL DEFAULT 0
  CHECK (refund_amount >= 0);

CREATE INDEX IF NOT EXISTS transaction_corrections_order_created_idx
  ON public.transaction_corrections (order_id, created_at DESC);

ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS corrected_at timestamptz;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS payment_schedule text;

UPDATE public.orders
SET payment_schedule = CASE
  WHEN order_type = 'Pre-Order' AND payment_type = 'deposit' THEN 'half_now_half_pickup'
  ELSE 'pay_now'
END
WHERE payment_schedule IS NULL OR payment_schedule = '';

ALTER TABLE public.orders ALTER COLUMN payment_schedule SET DEFAULT 'pay_now';
ALTER TABLE public.orders ALTER COLUMN payment_schedule SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'orders_payment_schedule_check'
      AND conrelid = 'public.orders'::regclass
  ) THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_payment_schedule_check
      CHECK (payment_schedule IN ('pay_now', 'pay_at_pickup', 'half_now_half_pickup'));
  END IF;
END;
$$;

UPDATE public.orders o
SET corrected_at = (
  SELECT min(c.created_at)
  FROM public.transaction_corrections c
  WHERE c.order_id = o.id
)
WHERE o.corrected_at IS NULL
  AND EXISTS (
    SELECT 1 FROM public.transaction_corrections c WHERE c.order_id = o.id
  );

ALTER TABLE public.transaction_corrections ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.transaction_corrections TO service_role;

CREATE OR REPLACE FUNCTION public.correct_order_transaction(
  p_order_id uuid,
  p_actor_id uuid,
  p_reason text,
  p_items jsonb,
  p_amount_paid numeric,
  p_payment_schedule text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_new_input_count integer;
  v_existing_input_count integer;
  v_unique_input_count integer;
  v_unique_new_input_count integer;
  v_original_items jsonb;
  v_corrected_items jsonb;
  v_original_snapshot jsonb;
  v_corrected_snapshot jsonb;
  v_subtotal numeric(10, 2);
  v_discount numeric(10, 2) := 0;
  v_discount_percentage numeric(5, 2);
  v_grand_total numeric(10, 2);
  v_payment_target numeric(10, 2);
  v_refund_amount numeric(10, 2) := 0;
  v_recorded_amount_paid numeric(10, 2) := 0;
  v_change_due numeric(10, 2) := 0;
  v_correction_id uuid;
  v_entry jsonb;
  v_quantity_changed boolean := false;
  v_items_changed boolean := false;
  v_schedule_changed boolean := false;
  v_checkout_reservation public.checkout_reservations%ROWTYPE;
  v_original_reservation_items jsonb := '[]'::jsonb;
  v_line record;
  v_desired_quantity integer;
  v_delta integer;
  v_stock numeric;
  v_other_reserved numeric;
  v_item_name text;
  v_item_unit text;
  v_batch record;
  v_remaining numeric;
  v_batch_unit text;
  v_available numeric;
  v_take numeric;
  v_take_batch numeric;
  v_daily_limit integer;
  v_reserved integer;
BEGIN
  IF p_order_id IS NULL OR p_actor_id IS NULL THEN
    RAISE EXCEPTION 'Order and admin identifiers are required.' USING ERRCODE = '22023';
  END IF;
  IF p_reason IS NULL OR char_length(btrim(p_reason)) < 5 OR char_length(p_reason) > 500 THEN
    RAISE EXCEPTION 'Enter a correction reason between 5 and 500 characters.' USING ERRCODE = '22023';
  END IF;
  IF p_amount_paid IS NULL OR p_amount_paid < 0 OR p_amount_paid > 99999999.99
     OR p_amount_paid <> round(p_amount_paid, 2) THEN
    RAISE EXCEPTION 'Amount received must be a non-negative amount with at most two decimal places.' USING ERRCODE = '22023';
  END IF;
  IF p_payment_schedule IS NULL
     OR p_payment_schedule NOT IN ('pay_now', 'pay_at_pickup', 'half_now_half_pickup') THEN
    RAISE EXCEPTION 'Choose a valid payment schedule.' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Order items must be submitted as a list.' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'At least one order item is required.' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_items) > 100 THEN
    RAISE EXCEPTION 'A correction may contain at most 100 order items.' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.admins WHERE id = p_actor_id) THEN
    RAISE EXCEPTION 'The correcting admin account could not be verified.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found.' USING ERRCODE = 'P0002';
  END IF;
  IF v_order.status = 'Cancelled' THEN
    RAISE EXCEPTION 'Cancelled orders cannot be corrected.' USING ERRCODE = '22023';
  END IF;
  IF v_order.status IN ('Ready', 'Completed') THEN
    RAISE EXCEPTION 'Ready or completed orders cannot be corrected.' USING ERRCODE = '22023';
  END IF;
  IF v_order.status NOT IN ('Pending Verification', 'Confirmed') THEN
    RAISE EXCEPTION 'Only pending or confirmed orders can be corrected.' USING ERRCODE = '22023';
  END IF;
  v_schedule_changed := v_order.payment_schedule IS DISTINCT FROM p_payment_schedule;

  SELECT count(*), count(DISTINCT lower(value->>'id'))
    INTO v_existing_input_count, v_unique_input_count
  FROM jsonb_array_elements(p_items) AS entries(value)
  WHERE coalesce(value->>'id', '') <> '';

  SELECT count(*), count(DISTINCT lower(value->>'product_id'))
    INTO v_new_input_count, v_unique_new_input_count
  FROM jsonb_array_elements(p_items) AS entries(value)
  WHERE coalesce(value->>'id', '') = '';

  IF v_unique_input_count <> v_existing_input_count
     OR v_unique_new_input_count <> v_new_input_count THEN
    RAISE EXCEPTION 'Each existing item and each added product may only appear once.' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_items) AS entries(value)
    WHERE (
         (coalesce(value->>'id', '') <> ''
          AND coalesce(value->>'id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
         OR (coalesce(value->>'id', '') = ''
             AND coalesce(value->>'product_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
       )
       OR (coalesce(value->>'id', '') <> '' AND value ? 'product_id')
       OR jsonb_typeof(value->'quantity') IS DISTINCT FROM 'number'
       OR coalesce(value->>'quantity', '') !~ '^[1-9][0-9]*$'
       OR CASE
         WHEN coalesce(value->>'quantity', '') ~ '^[0-9]+$'
         THEN (value->>'quantity')::numeric > 1000000
         ELSE false
       END
       OR jsonb_typeof(value->'order_slip_details') IS DISTINCT FROM 'object'
       OR jsonb_typeof(value->'special_instructions') IS DISTINCT FROM 'string'
       OR char_length(value->>'special_instructions') > 5000
       OR (value ? 'selected_price_options'
           AND jsonb_typeof(value->'selected_price_options') NOT IN ('object', 'null'))
       OR (
         coalesce(value->>'customer_reference_url', '') <> ''
         AND (
           char_length(value->>'customer_reference_url') > 2048
           OR value->>'customer_reference_url' !~* '^https?://'
         )
       )
  ) THEN
    RAISE EXCEPTION 'Each item needs a valid id or product, positive quantity, and valid order details.' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_items) AS entries(value)
    LEFT JOIN public.order_items oi
      ON oi.id = (entries.value->>'id')::uuid
     AND oi.order_id = p_order_id
    WHERE coalesce(entries.value->>'id', '') <> ''
      AND oi.id IS NULL
  ) THEN
    RAISE EXCEPTION 'An item does not belong to this order.' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_items) AS entries(value)
    LEFT JOIN public.products p
      ON p.id = (entries.value->>'product_id')::uuid
    WHERE coalesce(entries.value->>'id', '') = ''
      AND (
        p.id IS NULL
        OR coalesce(p.is_archived, false)
        OR p.category = 'Package'
        OR (
          coalesce(p.pricing_mode, 'fixed') = 'variable'
          AND NOT EXISTS (
            SELECT 1
            FROM jsonb_array_elements(coalesce(p.price_matrix, '[]'::jsonb)) AS matrix_entry(value)
            WHERE matrix_entry.value->'combo' = entries.value->'selected_price_options'
              AND coalesce(matrix_entry.value->>'price', '') ~ '^[0-9]+(\.[0-9]{1,2})?$'
          )
        )
        OR NOT (
          coalesce(p.order_type, '') = 'Both'
          OR (v_order.order_type = 'Buy Now' AND coalesce(p.order_type, '') = 'Pick-up Today')
          OR (v_order.order_type = 'Pre-Order' AND coalesce(p.order_type, '') = 'Pre-order')
        )
      )
  ) THEN
    RAISE EXCEPTION 'An added product is unavailable for this order type.' USING ERRCODE = '22023';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.order_items oi
    WHERE oi.order_id = p_order_id
      AND NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(p_items) AS entries(value)
        WHERE lower(entries.value->>'id') = oi.id::text
      )
    UNION ALL
    SELECT 1
    FROM jsonb_array_elements(p_items) AS entries(value)
    WHERE coalesce(entries.value->>'id', '') = ''
    UNION ALL
    SELECT 1
    FROM jsonb_array_elements(p_items) AS entries(value)
    JOIN public.order_items oi
      ON oi.id = (entries.value->>'id')::uuid
     AND oi.order_id = p_order_id
    WHERE oi.quantity <> (entries.value->>'quantity')::integer
  ) INTO v_quantity_changed;

  SELECT EXISTS (
    SELECT 1
    FROM public.order_items oi
    WHERE oi.order_id = p_order_id
      AND NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(p_items) AS entries(value)
        WHERE lower(entries.value->>'id') = oi.id::text
      )
    UNION ALL
    SELECT 1
    FROM jsonb_array_elements(p_items) AS entries(value)
    WHERE coalesce(entries.value->>'id', '') = ''
    UNION ALL
    SELECT 1
    FROM jsonb_array_elements(p_items) AS entries(value)
    JOIN public.order_items oi
      ON oi.id = (entries.value->>'id')::uuid
     AND oi.order_id = p_order_id
    WHERE oi.quantity <> (entries.value->>'quantity')::integer
       OR coalesce(oi.order_slip_details, '{}'::jsonb)
          IS DISTINCT FROM entries.value->'order_slip_details'
       OR coalesce(oi.special_instructions, '')
          IS DISTINCT FROM entries.value->>'special_instructions'
       OR coalesce(oi.customer_reference_url, '')
          IS DISTINCT FROM coalesce(entries.value->>'customer_reference_url', '')
  ) INTO v_items_changed;

  IF p_amount_paid = 0 AND NOT v_items_changed AND NOT v_schedule_changed THEN
    RAISE EXCEPTION 'No transaction changes were submitted.' USING ERRCODE = '22023';
  END IF;

  IF v_order.checkout_reservation_id IS NOT NULL THEN
    IF v_quantity_changed THEN
      SELECT * INTO v_checkout_reservation
      FROM public.checkout_reservations
      WHERE reservation_id = v_order.checkout_reservation_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'The order stock reservation could not be found.' USING ERRCODE = '22023';
      END IF;
    END IF;

    SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.product_id, i.material_id), '[]'::jsonb)
      INTO v_original_reservation_items
    FROM public.checkout_reservation_items i
    WHERE i.reservation_id = v_order.checkout_reservation_id;

    IF v_quantity_changed THEN
      IF v_checkout_reservation.state NOT IN ('active', 'proof_submitted', 'committed')
         OR v_checkout_reservation.order_id IS DISTINCT FROM p_order_id
         OR v_checkout_reservation.order_type <> v_order.order_type THEN
        RAISE EXCEPTION 'The order stock reservation is no longer active; quantity cannot be safely corrected.' USING ERRCODE = '22023';
      END IF;

      IF EXISTS (
        SELECT 1
        FROM public.order_items oi
        WHERE oi.order_id = p_order_id
          AND oi.product_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1
            FROM public.checkout_reservation_items i
            WHERE i.reservation_id = v_order.checkout_reservation_id
              AND i.product_id = oi.product_id
          )
      ) THEN
        RAISE EXCEPTION 'The order items do not match their stock reservation; quantity cannot be safely corrected.' USING ERRCODE = '22023';
      END IF;

      IF v_checkout_reservation.order_type = 'Buy Now' AND EXISTS (
        WITH expected AS (
          SELECT oi.product_id, cm.id AS material_id, sum(oi.quantity)::integer AS quantity
          FROM public.order_items oi
          LEFT JOIN public.celebration_materials cm ON cm.product_id = oi.product_id
          WHERE oi.order_id = p_order_id AND oi.product_id IS NOT NULL
          GROUP BY oi.product_id, cm.id
        ),
        reserved AS (
          SELECT i.product_id, i.material_id, sum(i.quantity)::integer AS quantity
          FROM public.checkout_reservation_items i
          WHERE i.reservation_id = v_order.checkout_reservation_id
          GROUP BY i.product_id, i.material_id
        )
        SELECT 1
        FROM expected e
        FULL JOIN reserved r
          ON e.product_id = r.product_id
         AND e.material_id IS NOT DISTINCT FROM r.material_id
        WHERE e.quantity IS DISTINCT FROM r.quantity
      ) THEN
        RAISE EXCEPTION 'The order quantities do not match their inventory reservation; quantity cannot be safely corrected.' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;

  IF v_quantity_changed
     AND v_order.order_type = 'Buy Now'
     AND v_order.checkout_reservation_id IS NULL THEN
    RAISE EXCEPTION 'This order has no inventory reservation; its items cannot be safely changed.' USING ERRCODE = '22023';
  END IF;

  SELECT coalesce(jsonb_agg(to_jsonb(oi) ORDER BY oi.id), '[]'::jsonb)
    INTO v_original_items
  FROM public.order_items oi
  WHERE oi.order_id = p_order_id;

  v_original_snapshot := jsonb_build_object(
    'order', to_jsonb(v_order),
    'items', v_original_items,
    'reservation_items', v_original_reservation_items
  );

  FOR v_entry IN SELECT value FROM jsonb_array_elements(p_items) AS entries(value)
  LOOP
    UPDATE public.order_items
    SET quantity = (v_entry->>'quantity')::integer,
        total_price = round(
          (v_entry->>'quantity')::numeric * unit_price,
          2
        ),
        order_slip_details = v_entry->'order_slip_details',
        special_instructions = v_entry->>'special_instructions',
        customer_reference_url = nullif(v_entry->>'customer_reference_url', '')
    WHERE id = nullif(v_entry->>'id', '')::uuid
      AND order_id = p_order_id;
  END LOOP;

  DELETE FROM public.order_items oi
  WHERE oi.order_id = p_order_id
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_items) AS entries(value)
      WHERE lower(entries.value->>'id') = oi.id::text
    );

  INSERT INTO public.order_items (
    order_id, product_id, product_name, quantity, unit_price, total_price,
    selected_price_options, order_slip_details, special_instructions, customer_reference_url
  )
  SELECT
    p_order_id,
    p.id,
    p.name,
    (entries.value->>'quantity')::integer,
    CASE WHEN coalesce(p.pricing_mode, 'fixed') = 'variable' THEN variable_price.price ELSE p.price END,
    round(
      (entries.value->>'quantity')::numeric
      * CASE WHEN coalesce(p.pricing_mode, 'fixed') = 'variable' THEN variable_price.price ELSE p.price END,
      2
    ),
    CASE WHEN coalesce(p.pricing_mode, 'fixed') = 'variable'
      THEN entries.value->'selected_price_options' ELSE NULL END,
    entries.value->'order_slip_details',
    entries.value->>'special_instructions',
    nullif(entries.value->>'customer_reference_url', '')
  FROM jsonb_array_elements(p_items) AS entries(value)
  JOIN public.products p ON p.id = (entries.value->>'product_id')::uuid
  LEFT JOIN LATERAL (
    SELECT (matrix_entry.value->>'price')::numeric AS price
    FROM jsonb_array_elements(coalesce(p.price_matrix, '[]'::jsonb)) AS matrix_entry(value)
    WHERE matrix_entry.value->'combo' = entries.value->'selected_price_options'
    LIMIT 1
  ) variable_price ON true
  WHERE coalesce(entries.value->>'id', '') = '';

  IF v_quantity_changed AND v_order.order_type = 'Pre-Order' THEN
    IF v_order.pickup_date IS NULL THEN
      RAISE EXCEPTION 'A pickup date is required to validate pre-order capacity.' USING ERRCODE = '22023';
    END IF;

    FOR v_line IN
      SELECT
        oi.product_id,
        sum(oi.quantity)::integer AS quantity,
        coalesce((
          SELECT sum((original_item.value->>'quantity')::integer)::integer
          FROM jsonb_array_elements(v_original_items) AS original_item(value)
          WHERE original_item.value->>'product_id' = oi.product_id::text
        ), 0) AS original_quantity
      FROM public.order_items oi
      WHERE oi.order_id = p_order_id AND oi.product_id IS NOT NULL
      GROUP BY oi.product_id
      ORDER BY oi.product_id
    LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended(
        v_line.product_id::text || ':' || v_order.pickup_date::text, 0
      ));

      SELECT daily_limit INTO v_daily_limit
      FROM public.products
      WHERE id = v_line.product_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'A product in this order no longer exists.' USING ERRCODE = '22023';
      END IF;

      IF coalesce(v_daily_limit, 0) > 0 THEN
        SELECT coalesce(sum(oi.quantity), 0)::integer INTO v_reserved
        FROM public.order_items oi
        JOIN public.orders o ON o.id = oi.order_id
        WHERE oi.product_id = v_line.product_id
          AND o.order_type = 'Pre-Order'
          AND o.pickup_date = v_order.pickup_date
          AND o.status <> 'Cancelled'
          AND o.id <> p_order_id;

        v_reserved := v_reserved + coalesce((
          SELECT sum(i.quantity)::integer
          FROM public.checkout_reservation_items i
          JOIN public.checkout_reservations r USING (reservation_id)
          WHERE i.product_id = v_line.product_id
            AND r.pickup_date = v_order.pickup_date
            AND r.order_type = 'Pre-Order'
            AND r.state IN ('active', 'proof_submitted')
            AND r.order_id IS NULL
            AND (r.state = 'proof_submitted' OR r.expires_at > now())
        ), 0);

        v_reserved := v_reserved + coalesce((
          SELECT sum(r.quantity)::integer
          FROM public.preorder_capacity_reservations r
          WHERE r.product_id = v_line.product_id
            AND r.pickup_date = v_order.pickup_date
            AND r.state = 'active'
            AND (r.expires_at IS NULL OR r.expires_at > now())
        ), 0);

        IF v_line.quantity > v_line.original_quantity
           AND v_reserved + v_line.quantity > v_daily_limit THEN
          RAISE EXCEPTION 'Corrected quantity exceeds the remaining pre-order capacity for "%".',
            v_line.product_id USING ERRCODE = '22023';
        END IF;
      END IF;
    END LOOP;
  END IF;

  IF v_quantity_changed
     AND v_order.checkout_reservation_id IS NOT NULL
     AND v_checkout_reservation.order_type = 'Buy Now' THEN
    FOR v_line IN
      WITH desired AS (
        SELECT oi.product_id, cm.id AS material_id, sum(oi.quantity)::integer AS quantity
        FROM public.order_items oi
        LEFT JOIN public.celebration_materials cm ON cm.product_id = oi.product_id
        WHERE oi.order_id = p_order_id AND oi.product_id IS NOT NULL
        GROUP BY oi.product_id, cm.id
      ),
      original AS (
        SELECT product_id, material_id, sum(quantity)::integer AS quantity
        FROM jsonb_to_recordset(v_original_reservation_items)
          AS reservation_item(product_id uuid, material_id uuid, quantity integer)
        GROUP BY product_id, material_id
      )
      SELECT
        coalesce(o.product_id, d.product_id) AS product_id,
        coalesce(o.material_id, d.material_id) AS material_id,
        coalesce(o.quantity, 0)::integer AS original_quantity,
        coalesce(d.quantity, 0)::integer AS desired_quantity
      FROM original o
      FULL JOIN desired d
        ON o.product_id = d.product_id
       AND o.material_id IS NOT DISTINCT FROM d.material_id
      ORDER BY coalesce(o.product_id, d.product_id),
        coalesce(o.material_id, d.material_id) NULLS FIRST
    LOOP
      v_desired_quantity := v_line.desired_quantity;
      v_delta := v_desired_quantity - v_line.original_quantity;
      IF v_delta = 0 THEN CONTINUE; END IF;

      PERFORM pg_advisory_xact_lock(hashtextextended(
        coalesce(v_line.material_id::text, v_line.product_id::text) || ':stock', 0
      ));

      IF v_line.material_id IS NOT NULL THEN
        SELECT name, unit, stock_quantity
          INTO v_item_name, v_item_unit, v_stock
        FROM public.celebration_materials
        WHERE id = v_line.material_id
        FOR UPDATE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'A reserved material no longer exists.' USING ERRCODE = '22023';
        END IF;

        IF v_checkout_reservation.state IN ('active', 'proof_submitted') THEN
          SELECT coalesce(sum(i.quantity), 0) INTO v_other_reserved
          FROM public.checkout_reservation_items i
          JOIN public.checkout_reservations r USING (reservation_id)
          WHERE i.material_id = v_line.material_id
            AND r.order_type = 'Buy Now'
            AND r.reservation_id <> v_order.checkout_reservation_id
            AND r.state IN ('active', 'proof_submitted')
            AND (r.state = 'proof_submitted' OR r.expires_at > now());
          IF v_delta > 0 AND v_stock < v_other_reserved + v_desired_quantity THEN
            RAISE EXCEPTION 'There is not enough available stock to correct this order quantity.' USING ERRCODE = '22023';
          END IF;
        ELSE
          SELECT coalesce(sum(i.quantity), 0) INTO v_other_reserved
          FROM public.checkout_reservation_items i
          JOIN public.checkout_reservations r USING (reservation_id)
          WHERE i.material_id = v_line.material_id
            AND r.order_type = 'Buy Now'
            AND r.state IN ('active', 'proof_submitted')
            AND (r.state = 'proof_submitted' OR r.expires_at > now());
          IF v_delta > 0 AND v_stock < v_other_reserved + v_delta THEN
            RAISE EXCEPTION 'There is not enough unreserved material stock for the corrected quantity.' USING ERRCODE = '22023';
          END IF;
        END IF;

        IF v_checkout_reservation.state = 'committed' THEN
          IF v_delta > 0 THEN
            UPDATE public.celebration_materials
            SET stock_quantity = stock_quantity - v_delta
            WHERE id = v_line.material_id
              AND stock_quantity >= v_delta;
            IF NOT FOUND THEN
              RAISE EXCEPTION 'Material stock changed before the quantity correction.' USING ERRCODE = '22023';
            END IF;

            v_remaining := v_delta;
            FOR v_batch IN
              SELECT id, remaining_quantity, remaining_unit
              FROM public.inventory_logs
              WHERE material_id = v_line.material_id
                AND transaction_type = 'IN'
                AND voided_at IS NULL
                AND remaining_quantity > 0
              ORDER BY expiration_date ASC NULLS LAST, created_at ASC
              FOR UPDATE
            LOOP
              EXIT WHEN v_remaining <= 0;
              v_batch_unit := coalesce(v_batch.remaining_unit, v_item_unit);
              v_available := public.convert_inventory_quantity(
                v_batch.remaining_quantity, v_batch_unit, v_item_unit
              );
              IF v_available IS NULL THEN
                RAISE EXCEPTION 'Inventory batch unit is incompatible for material %.', v_line.material_id USING ERRCODE = '22023';
              END IF;
              v_take := least(v_available, v_remaining);
              v_take_batch := public.convert_inventory_quantity(v_take, v_item_unit, v_batch_unit);
              UPDATE public.inventory_logs
              SET remaining_quantity = greatest(0, remaining_quantity - v_take_batch)
              WHERE id = v_batch.id;
              v_remaining := v_remaining - v_take;
            END LOOP;
          ELSE
            UPDATE public.celebration_materials
            SET stock_quantity = stock_quantity + abs(v_delta)
            WHERE id = v_line.material_id;
            INSERT INTO public.inventory_logs (
              item_type, item_name, transaction_type, quantity, cost, action,
              material_id, unit, remaining_quantity, remaining_unit
            ) VALUES (
              'material', v_item_name, 'IN', abs(v_delta), 0,
              'Order Quantity Correction', v_line.material_id, v_item_unit,
              abs(v_delta), v_item_unit
            );
          END IF;
        END IF;
      ELSE
        SELECT stock_quantity INTO v_stock
        FROM public.products
        WHERE id = v_line.product_id
        FOR UPDATE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'A reserved product no longer exists.' USING ERRCODE = '22023';
        END IF;

        IF v_checkout_reservation.state IN ('active', 'proof_submitted') THEN
          SELECT coalesce(sum(i.quantity), 0) INTO v_other_reserved
          FROM public.checkout_reservation_items i
          JOIN public.checkout_reservations r USING (reservation_id)
          WHERE i.product_id = v_line.product_id
            AND i.material_id IS NULL
            AND r.order_type = 'Buy Now'
            AND r.reservation_id <> v_order.checkout_reservation_id
            AND r.state IN ('active', 'proof_submitted')
            AND (r.state = 'proof_submitted' OR r.expires_at > now());
          IF v_delta > 0 AND v_stock < v_other_reserved + v_desired_quantity THEN
            RAISE EXCEPTION 'There is not enough available stock to correct this order quantity.' USING ERRCODE = '22023';
          END IF;
        ELSE
          SELECT coalesce(sum(i.quantity), 0) INTO v_other_reserved
          FROM public.checkout_reservation_items i
          JOIN public.checkout_reservations r USING (reservation_id)
          WHERE i.product_id = v_line.product_id
            AND i.material_id IS NULL
            AND r.order_type = 'Buy Now'
            AND r.state IN ('active', 'proof_submitted')
            AND (r.state = 'proof_submitted' OR r.expires_at > now());
          IF v_delta > 0 AND v_stock < v_other_reserved + v_delta THEN
            RAISE EXCEPTION 'There is not enough unreserved product stock for the corrected quantity.' USING ERRCODE = '22023';
          END IF;
        END IF;

        IF v_checkout_reservation.state = 'committed' THEN
          IF v_delta > 0 THEN
            UPDATE public.products
            SET stock_quantity = stock_quantity - v_delta
            WHERE id = v_line.product_id
              AND stock_quantity >= v_delta;
            IF NOT FOUND THEN
              RAISE EXCEPTION 'Product stock changed before the quantity correction.' USING ERRCODE = '22023';
            END IF;
          ELSE
            UPDATE public.products
            SET stock_quantity = stock_quantity + abs(v_delta)
            WHERE id = v_line.product_id;
          END IF;
        END IF;
      END IF;
    END LOOP;

  END IF;

  IF v_quantity_changed AND v_order.checkout_reservation_id IS NOT NULL THEN
    DELETE FROM public.checkout_reservation_items
    WHERE reservation_id = v_order.checkout_reservation_id;

    INSERT INTO public.checkout_reservation_items (
      reservation_id, product_id, material_id, quantity
    )
    SELECT
      v_order.checkout_reservation_id,
      oi.product_id,
      CASE WHEN v_order.order_type = 'Buy Now' THEN cm.id ELSE NULL END,
      sum(oi.quantity)::integer
    FROM public.order_items oi
    LEFT JOIN public.celebration_materials cm ON cm.product_id = oi.product_id
    WHERE oi.order_id = p_order_id AND oi.product_id IS NOT NULL
    GROUP BY oi.product_id, CASE WHEN v_order.order_type = 'Buy Now' THEN cm.id ELSE NULL END;
  END IF;

  SELECT coalesce(sum(total_price), 0)::numeric(10, 2)
    INTO v_subtotal
  FROM public.order_items
  WHERE order_id = p_order_id;

  IF coalesce(v_order.discount->>'percentage', '') ~ '^[0-9]+(\.[0-9]{1,2})?$' THEN
    v_discount_percentage := (v_order.discount->>'percentage')::numeric;
    IF v_discount_percentage > 100 THEN
      RAISE EXCEPTION 'Stored discount percentage is invalid; correct the discount before changing this transaction.' USING ERRCODE = '22023';
    END IF;
    v_discount := round(v_subtotal * v_discount_percentage / 100, 2);
    v_order.discount := jsonb_set(
      CASE
        WHEN jsonb_typeof(v_order.discount) = 'object' THEN v_order.discount
        ELSE '{}'::jsonb
      END,
      '{amount}',
      to_jsonb(v_discount),
      true
    );
  ELSIF coalesce(v_order.discount->>'amount', v_order.discount->>'value', '') ~ '^[0-9]+(\.[0-9]{1,2})?$' THEN
    v_discount := (coalesce(v_order.discount->>'amount', v_order.discount->>'value'))::numeric;
  END IF;

  v_grand_total := greatest(
    0,
    round(v_subtotal + v_order.additional_charge - v_discount, 2)
  )::numeric(10, 2);

  v_refund_amount := greatest(v_order.amount_paid - v_grand_total, 0)::numeric(10, 2);
  v_payment_target := CASE p_payment_schedule
    WHEN 'pay_at_pickup' THEN 0
    WHEN 'half_now_half_pickup' THEN ceil(v_grand_total / 2)::numeric(10, 2)
    ELSE v_grand_total
  END;
  v_recorded_amount_paid := least(v_order.amount_paid, v_grand_total)
    + least(p_amount_paid, greatest(v_payment_target - v_order.amount_paid, 0));
  v_change_due := CASE
    WHEN v_order.source = 'walk-in' THEN greatest(
      p_amount_paid - greatest(v_payment_target - v_order.amount_paid, 0), 0
    )
    ELSE 0
  END::numeric(10, 2);

  UPDATE public.orders
  SET subtotal = v_subtotal,
      grand_total = v_grand_total,
      discount = v_order.discount,
      amount_paid = v_recorded_amount_paid,
      balance = greatest(v_grand_total - v_recorded_amount_paid, 0),
      corrected_at = now(),
      payment_schedule = p_payment_schedule,
      payment_type = CASE
        WHEN v_recorded_amount_paid >= v_grand_total THEN 'full'::public.payment_type
        ELSE v_order.payment_type
      END
  WHERE id = p_order_id;

  SELECT coalesce(jsonb_agg(to_jsonb(oi) ORDER BY oi.id), '[]'::jsonb)
    INTO v_corrected_items
  FROM public.order_items oi
  WHERE oi.order_id = p_order_id;

  v_corrected_snapshot := jsonb_build_object(
    'order', (
      SELECT to_jsonb(o)
      FROM public.orders o
      WHERE o.id = p_order_id
    ),
    'items', v_corrected_items,
    'reservation_items', (
      SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.product_id, i.material_id), '[]'::jsonb)
      FROM public.checkout_reservation_items i
      WHERE i.reservation_id = v_order.checkout_reservation_id
    )
  );

  INSERT INTO public.transaction_corrections (
    order_id, actor_id, reason, original_snapshot, corrected_snapshot, refund_amount
  )
  VALUES (
    p_order_id, p_actor_id, btrim(p_reason), v_original_snapshot, v_corrected_snapshot, v_refund_amount
  )
  RETURNING id INTO v_correction_id;

  RETURN jsonb_build_object(
    'correction_id', v_correction_id,
    'order_id', p_order_id,
    'previous_total', v_order.grand_total,
    'corrected_total', v_grand_total,
    'amount_paid', v_recorded_amount_paid,
    'amount_received', p_amount_paid,
    'payment_target_now', v_payment_target,
    'payment_schedule', p_payment_schedule,
    'change_due', v_change_due,
    'refund_amount', v_refund_amount,
    'balance', greatest(v_grand_total - v_recorded_amount_paid, 0)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.correct_order_transaction(uuid, uuid, text, jsonb, numeric, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.correct_order_transaction(uuid, uuid, text, jsonb, numeric, text) TO service_role;

NOTIFY pgrst, 'reload schema';
