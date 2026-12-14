import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ChevronDown, Clock3, ImagePlus, Plus, Repeat2, Trash2, X,
} from 'lucide-react';
import { apiClient } from '../../services/apiClient';
import { uploadImageFile } from '../shared/orderSlipUploads';

const ORDERS_API_URL = `${import.meta.env.VITE_API_URL}/allOrders`;
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL
  || import.meta.env.VITE_API_URL
  || 'http://localhost:3000/api';
const PRODUCTS_API_URL = `${API_BASE_URL}/online-ordering/products/catalog`;
const MAX_REFERENCE_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_REFERENCE_IMAGE_LABEL = '5MB';

/* ---------- shared style tokens ---------- */
const inputCls = 'mt-1 w-full rounded-lg border border-[#DED4CC] bg-white px-3 py-2 text-sm font-normal text-[#3B1F0A] outline-none focus:border-[#5A453C] focus:ring-2 focus:ring-[#5A453C]/15 disabled:bg-slate-100 disabled:text-slate-500';
const labelCls = 'block text-xs font-semibold text-[#5A453C]';
const ghostBtn = 'inline-flex min-h-10 items-center justify-center gap-1.5 rounded-lg border border-[#DED4CC] px-3 text-xs font-semibold text-[#5A453C] hover:bg-[#F5EFEB] disabled:cursor-not-allowed disabled:opacity-50';

/* ---------- helpers ---------- */
function formatPeso(value) {
  return `₱${Number(value || 0).toLocaleString('en-PH', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function getSnapshotTotal(snapshot) {
  return snapshot?.order?.grand_total ?? 0;
}

function getDefaultPaymentSchedule(order) {
  if (order?.payment_schedule) return order.payment_schedule;
  return (order?.order_type ?? order?.orderType) === 'Pre-Order'
    && (order?.payment_type ?? order?.paymentType) === 'deposit'
    ? 'half_now_half_pickup'
    : 'pay_now';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getSlipDetails(value) {
  return isPlainObject(value) ? value : {};
}

function getSlipContext(item) {
  const details = getSlipDetails(item.order_slip_details);
  const productId = String(item.product_id || '');
  const nestedKey = productId && isPlainObject(details[productId])
    ? productId
    : Object.keys(details).length === 1 && isPlainObject(details[Object.keys(details)[0]])
      ? Object.keys(details)[0]
      : '';
  return {
    path: nestedKey,
    values: nestedKey ? details[nestedKey] : details,
  };
}

function getPriceGroups(product) {
  if (Array.isArray(product?.price_groups) && product.price_groups.length > 0) {
    return product.price_groups;
  }
  const firstCombo = product?.price_matrix?.[0]?.combo;
  return isPlainObject(firstCombo)
    ? Object.keys(firstCombo).map(name => ({
      name,
      options: [...new Set(product.price_matrix.map(entry => entry.combo?.[name]).filter(Boolean))],
    }))
    : [];
}

function getCatalogPrice(product, selectedOptions = {}) {
  if (product?.pricing_mode !== 'variable') {
    const price = Number(product?.price);
    return Number.isFinite(price) ? price : null;
  }
  const priceEntry = product.price_matrix?.find(entry => (
    isPlainObject(entry.combo)
    && Object.keys(entry.combo).length === Object.keys(selectedOptions).length
    && Object.entries(entry.combo).every(([key, value]) => selectedOptions[key] === value)
  ));
  const price = Number(priceEntry?.price);
  return priceEntry && Number.isFinite(price) ? price : null;
}

function isEmptySlipValue(field, value) {
  return ['Multi-image', 'Multi-select'].includes(field.type)
    ? !Array.isArray(value) || value.length === 0
    : value === null || value === undefined || String(value).trim() === '';
}

function isOptionalField(field) {
  return field.optional === true || field.isOptional === true || field.required === false;
}

function hasCompleteSlip(item, product) {
  return item.id || !product || !item.product_id
    || (product.order_slip_fields || []).every(field => (
      isOptionalField(field) || !isEmptySlipValue(field, getSlipContext(item).values[field.label])
    ));
}

function getChangedItems(correction) {
  const before = correction.original_snapshot?.items || [];
  const after = correction.corrected_snapshot?.items || [];
  const beforeById = new Map(before.map(item => [item.id, item]));
  const afterById = new Map(after.map(item => [item.id, item]));

  const removed = before
    .filter(item => !afterById.has(item.id))
    .map(item => ({
      action: 'Removed',
      name: item.product_name || 'Order item',
      before: `${item.quantity} × ${formatPeso(item.unit_price)}`,
    }));
  const changed = after.flatMap(item => {
    const old = beforeById.get(item.id);
    if (!old) {
      return [{
        action: 'Added',
        name: item.product_name || 'Order item',
        after: `${item.quantity} × ${formatPeso(item.unit_price)}`,
      }];
    }
    const changes = [];
    if (Number(old.quantity) !== Number(item.quantity)
      || Number(old.unit_price) !== Number(item.unit_price)) {
      changes.push({
        action: 'Updated',
        name: item.product_name || 'Order item',
        before: `${old.quantity} × ${formatPeso(old.unit_price)}`,
        after: `${item.quantity} × ${formatPeso(item.unit_price)}`,
      });
    }
    if (JSON.stringify(getSlipDetails(old.order_slip_details))
      !== JSON.stringify(getSlipDetails(item.order_slip_details))) {
      changes.push({ action: 'Order slip updated', name: item.product_name || 'Order item' });
    }
    if ((old.special_instructions || '') !== (item.special_instructions || '')) {
      changes.push({ action: 'Special instructions updated', name: item.product_name || 'Order item' });
    }
    if ((old.customer_reference_url || '') !== (item.customer_reference_url || '')) {
      changes.push({ action: 'Reference updated', name: item.product_name || 'Order item' });
    }
    return changes;
  });
  const scheduleLabels = {
    pay_now: 'Pay now',
    pay_at_pickup: 'Pay at pickup',
    half_now_half_pickup: 'Half now, half at pickup',
  };
  const oldSchedule = correction.original_snapshot?.order?.payment_schedule;
  const newSchedule = correction.corrected_snapshot?.order?.payment_schedule;
  const scheduleChange = oldSchedule && newSchedule && oldSchedule !== newSchedule
    ? [{
      action: 'Payment schedule updated',
      name: '',
      before: scheduleLabels[oldSchedule] || oldSchedule,
      after: scheduleLabels[newSchedule] || newSchedule,
    }]
    : [];
  return [...removed, ...changed, ...scheduleChange];
}

/* ---------- small UI pieces ---------- */
function Badge({ tone = 'neutral', children }) {
  const tones = {
    neutral: 'bg-[#F5EFEB] text-[#5A453C]',
    new: 'bg-emerald-50 text-emerald-700',
    edited: 'bg-amber-50 text-amber-800',
    error: 'bg-red-50 text-red-700',
  };
  return (
    <span className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${tones[tone]}`}>
      {children}
    </span>
  );
}

/** Generic accordion used for the history and the item detail sections. */
function Accordion({ title, icon, badge, open, onToggle, children, className = '' }) {
  const id = useId();
  return (
    <div className={className}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={id}
        className="flex w-full items-center justify-between gap-3 rounded-lg px-1 py-2 text-left hover:bg-[#FAF7F4]"
      >
        <span className="flex min-w-0 items-center gap-2 text-sm font-bold text-[#3B1F0A]">
          {icon}
          <span className="truncate">{title}</span>
          {badge}
        </span>
        <ChevronDown size={16} className={`shrink-0 text-[#8A7264] transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && <div id={id} className="pt-2">{children}</div>}
    </div>
  );
}

function SummaryRow({ label, value, strong, muted }) {
  return (
    <div className={`flex items-baseline justify-between gap-3 text-sm ${strong ? 'font-bold text-[#3B1F0A]' : muted ? 'text-[#8A7264]' : 'text-[#5A453C]'}`}>
      <span>{label}</span>
      <span className="tabular-nums">{value}</span>
    </div>
  );
}

function SlipField({ field, item, disabled, onChange }) {
  const value = getSlipContext(item).values[field.label];
  const isMultiImage = field.type === 'Multi-image';
  const isMultiSelect = field.type === 'Multi-select';
  const isArrayField = isMultiImage || isMultiSelect;
  const valueForInput = Array.isArray(value) ? value.join('\n') : String(value ?? '');
  const fieldLabel = (
    <>
      {field.label}
      {isOptionalField(field)
        ? <span className="ml-1 font-normal text-[#8A7264]">(optional)</span>
        : <span className="ml-0.5 text-red-600">*</span>}
    </>
  );
  const options = Array.isArray(field.options) ? field.options : [];

  if (isMultiSelect) {
    const selectedValues = Array.isArray(value) ? value : [];
    return (
      <label className={`${labelCls} sm:col-span-2`}>
        {fieldLabel}
        <select
          multiple
          value={selectedValues}
          onChange={event => onChange(field.label, Array.from(event.target.selectedOptions, o => o.value), true)}
          disabled={disabled}
          className={`${inputCls} min-h-24`}
        >
          {selectedValues.filter(s => !options.includes(s)).map(s => <option key={s} value={s}>{s}</option>)}
          {options.map(option => <option key={option} value={option}>{option}</option>)}
        </select>
        <span className="mt-1 block text-[11px] font-normal text-[#8A7264]">Hold Ctrl/Cmd to select multiple.</span>
      </label>
    );
  }

  if (field.type === 'Select') {
    return (
      <label className={labelCls}>
        {fieldLabel}
        <select
          value={valueForInput}
          onChange={event => onChange(field.label, event.target.value, false)}
          disabled={disabled}
          className={inputCls}
        >
          <option value="">Select…</option>
          {valueForInput && !options.includes(valueForInput) && <option value={valueForInput}>{valueForInput}</option>}
          {options.map(option => <option key={option} value={option}>{option}</option>)}
        </select>
      </label>
    );
  }

  if (field.type === 'Textarea' || isArrayField) {
    return (
      <label className={`${labelCls} sm:col-span-2`}>
        {fieldLabel}
        <textarea
          value={valueForInput}
          onChange={event => onChange(field.label, event.target.value, isArrayField)}
          disabled={disabled}
          rows={2}
          placeholder={isMultiImage ? 'One image URL per line' : `Enter ${field.label}`}
          className={`${inputCls} resize-y`}
        />
      </label>
    );
  }

  return (
    <label className={labelCls}>
      {fieldLabel}
      <input
        type={field.type === 'Number' ? 'number' : 'text'}
        value={valueForInput}
        onChange={event => onChange(field.label, event.target.value, false)}
        disabled={disabled}
        className={inputCls}
      />
    </label>
  );
}

function ItemCard({
  item, original, product, availableProducts, canEdit, replacing,
  onChange, onChangePriceOption, onChangeSlip, onChangeReferenceUrl, onChangeReferenceFile,
  onToggleReplace, onReplace, onRemove,
}) {
  const [referenceFileError, setReferenceFileError] = useState('');
  const referenceUrlInputId = useId();
  const referenceFileInputRef = useRef(null);
  const isNew = !item.id;
  const priceGroups = isNew && product?.pricing_mode === 'variable' ? getPriceGroups(product) : [];
  const slipContext = getSlipContext(item);
  const configuredFields = Array.isArray(product?.order_slip_fields)
    ? product.order_slip_fields.filter(field => field?.label)
    : [];
  const configuredLabels = new Set(configuredFields.map(field => field.label));
  const legacyFields = Object.keys(slipContext.values)
    .filter(label => !configuredLabels.has(label))
    .map(label => ({
      label,
      type: Array.isArray(slipContext.values[label]) ? 'Multi-image' : 'Textarea',
      optional: true,
    }));
  const slipFields = [...configuredFields, ...legacyFields];

  const quantity = Number(item.quantity);
  const price = Number(item.unit_price);
  const lineTotal = Number.isFinite(quantity) && Number.isFinite(price) ? quantity * price : 0;
  const incomplete = isNew && (!hasCompleteSlip(item, product) || !item.unit_price.trim());
  const edited = !!original && (
    Number(original.quantity) !== quantity
    || JSON.stringify(getSlipDetails(original.order_slip_details)) !== JSON.stringify(getSlipDetails(item.order_slip_details))
    || (original.special_instructions || '') !== (item.special_instructions || '')
    || (original.customer_reference_url || '') !== (item.customer_reference_url || '')
    || !!item.customer_reference_file
  );

  const detailCount = priceGroups.length + slipFields.length + 2;
  const [detailsOpen, setDetailsOpen] = useState(isNew);

  return (
    <li className={`rounded-xl border bg-white ${incomplete ? 'border-red-300' : edited || isNew ? 'border-amber-300' : 'border-[#EAE4E0]'}`}>
      {/* Row 1: identity + actions */}
      <div className="flex items-start justify-between gap-3 p-3 sm:p-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <p className="break-words text-sm font-semibold text-[#3B1F0A]">{item.name}</p>
            {isNew && <Badge tone="new">New</Badge>}
            {edited && <Badge tone="edited">Edited</Badge>}
            {incomplete && <Badge tone="error">Needs details</Badge>}
          </div>
          {original && (
            <p className="mt-1 text-xs text-[#8A7264]">
              Original: {original.quantity} × {formatPeso(original.unit_price)}
            </p>
          )}
        </div>
        <div className="flex shrink-0 gap-2">
          <button
            type="button"
            onClick={onToggleReplace}
            disabled={!canEdit || availableProducts.length === 0}
            aria-label={`Replace ${item.name}`}
            aria-expanded={replacing}
            className={ghostBtn}
          >
            <Repeat2 size={14} /> <span className="hidden sm:inline">Replace</span>
          </button>
          <button
            type="button"
            onClick={onRemove}
            disabled={!canEdit}
            aria-label={`Remove ${item.name}`}
            className="inline-flex min-h-10 min-w-10 items-center justify-center rounded-lg border border-red-200 text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Trash2 size={15} />
          </button>
        </div>
      </div>

      {replacing && (
        <div className="px-3 pb-3 sm:px-4">
          <select
            value=""
            onChange={event => onReplace(event.target.value)}
            aria-label={`Replace ${item.name} with`}
            className="min-h-10 w-full rounded-lg border border-[#DED4CC] bg-white px-3 text-sm"
          >
            <option value="">Choose replacement…</option>
            {availableProducts.map(p => (
              <option key={p.id} value={p.id}>
                {p.name} — {p.pricing_mode === 'variable' ? 'Variable price' : formatPeso(p.price)}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Row 2: quantity / price / line total */}
      <div className="grid grid-cols-3 gap-2 border-t border-[#EAE4E0] bg-[#FAF7F4] px-3 py-3 sm:gap-3 sm:px-4">
        <label className={labelCls}>
          Quantity
          <input
            type="number"
            min="1"
            max="1000000"
            step="1"
            inputMode="numeric"
            value={item.quantity}
            disabled={!canEdit}
            onChange={event => onChange('quantity', event.target.value)}
            className={inputCls}
          />
        </label>
        <div className={labelCls}>
          Unit price
          <p className="mt-1 flex min-h-[38px] items-center text-sm font-semibold tabular-nums text-[#3B1F0A]">
            {item.unit_price.trim() ? formatPeso(item.unit_price) : <span className="text-xs font-normal text-[#8A7264]">Select options</span>}
          </p>
        </div>
        <div className={`${labelCls} text-right`}>
          Line total
          <p className="mt-1 flex min-h-[38px] items-center justify-end text-sm font-bold tabular-nums text-[#3B1F0A]">
            {formatPeso(lineTotal)}
          </p>
        </div>
      </div>

      {/* Row 3: details accordion */}
      <div className="border-t border-[#EAE4E0] px-3 pb-3 pt-1 sm:px-4">
        <Accordion
          title="Order slip & details"
          open={detailsOpen}
          onToggle={() => setDetailsOpen(open => !open)}
          badge={<span className="text-xs font-normal text-[#8A7264]">{detailCount} fields</span>}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            {priceGroups.map(group => (
              <label key={group.name} className={labelCls}>
                {group.name} <span className="text-red-600">*</span>
                <select
                  value={item.selected_price_options?.[group.name] || ''}
                  onChange={event => onChangePriceOption(group.name, event.target.value)}
                  disabled={!canEdit}
                  required
                  className={inputCls}
                >
                  <option value="">Select {group.name}…</option>
                  {(group.options || []).map((option, index) => (
                    <option key={`${group.name}-${index}`} value={option}>{option}</option>
                  ))}
                </select>
              </label>
            ))}
            {slipFields.map(field => (
              <SlipField key={field.label} field={field} item={item} disabled={!canEdit} onChange={onChangeSlip} />
            ))}
            <label className={`${labelCls} sm:col-span-2`}>
              Special instructions <span className="font-normal text-[#8A7264]">(optional)</span>
              <textarea
                value={item.special_instructions}
                onChange={event => onChange('special_instructions', event.target.value)}
                disabled={!canEdit}
                maxLength={5000}
                rows={2}
                className={`${inputCls} resize-y`}
              />
            </label>
            <div className={`${labelCls} sm:col-span-2`}>
              <label htmlFor={referenceUrlInputId}>
                Customer reference image <span className="font-normal text-[#8A7264]">(optional — URL or file, max {MAX_REFERENCE_IMAGE_LABEL})</span>
              </label>
              <div className="mt-1 flex items-center gap-2">
                <input
                  id={referenceUrlInputId}
                  type="url"
                  value={item.customer_reference_url}
                  onChange={event => {
                    onChangeReferenceUrl(event.target.value);
                    setReferenceFileError('');
                  }}
                  disabled={!canEdit}
                  maxLength={2048}
                  placeholder="Paste an image URL (https://…)"
                  className="min-h-10 min-w-0 flex-1 rounded-lg border border-[#DED4CC] bg-white px-3 py-2 text-sm font-normal text-[#3B1F0A] outline-none focus:border-[#5A453C] focus:ring-2 focus:ring-[#5A453C]/15 disabled:bg-slate-100 disabled:text-slate-500"
                />
                <button
                  type="button"
                  onClick={() => referenceFileInputRef.current?.click()}
                  disabled={!canEdit}
                  className={`${ghostBtn} shrink-0`}
                >
                  <ImagePlus size={15} /> Choose image
                </button>
                <input
                  ref={referenceFileInputRef}
                  type="file"
                  accept="image/*"
                  disabled={!canEdit}
                  className="hidden"
                  onChange={event => {
                    const file = event.target.files?.[0];
                    event.target.value = '';
                    if (!file) return;
                    if (file.size > MAX_REFERENCE_IMAGE_BYTES) {
                      setReferenceFileError(`File is too large. Maximum size is ${MAX_REFERENCE_IMAGE_LABEL}.`);
                      return;
                    }
                    if (file.type && !file.type.startsWith('image/')) {
                      setReferenceFileError('Choose an image file.');
                      return;
                    }
                    setReferenceFileError('');
                    onChangeReferenceFile(file);
                  }}
                />
              </div>
              <span className="mt-1 block font-normal text-[#8A7264]">Use either a direct image URL or upload an image file.</span>
              {(item.customer_reference_file || referenceFileError) && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                {item.customer_reference_file && (
                  <>
                    <span className="max-w-full truncate text-xs text-[#5A453C]" title={item.customer_reference_file.name}>
                      {item.customer_reference_file.name}
                    </span>
                    <button
                      type="button"
                      onClick={() => onChangeReferenceFile(null)}
                      disabled={!canEdit}
                      className="text-xs font-semibold text-red-700 hover:underline disabled:opacity-50"
                    >
                      Remove file
                    </button>
                  </>
                )}
                {referenceFileError && <span role="alert" className="text-xs font-normal text-red-700">{referenceFileError}</span>}
                </div>
              )}
            </div>
          </div>
        </Accordion>
      </div>
    </li>
  );
}

function HistoryEntry({ correction }) {
  const [open, setOpen] = useState(false);
  const changes = useMemo(() => getChangedItems(correction), [correction]);
  return (
    <li className="rounded-xl border border-[#EAE4E0] p-3 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="font-semibold text-[#3B1F0A]">{new Date(correction.created_at).toLocaleString()}</span>
        <span className="text-xs text-[#8A7264]">
          {correction.admins?.name || `Admin ${String(correction.actor_id || '').slice(0, 8)}`}
        </span>
      </div>
      <p className="mt-1 break-words text-[#5A453C]">{correction.reason}</p>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-[#8A7264]">
        <dt>Total</dt>
        <dd className="tabular-nums">{formatPeso(getSnapshotTotal(correction.original_snapshot))} → {formatPeso(getSnapshotTotal(correction.corrected_snapshot))}</dd>
        <dt>Paid</dt>
        <dd className="tabular-nums">{formatPeso(correction.original_snapshot?.order?.amount_paid)} → {formatPeso(correction.corrected_snapshot?.order?.amount_paid)}</dd>
        {Number(correction.refund_amount) > 0 && <><dt>Refund recorded</dt><dd className="tabular-nums">{formatPeso(correction.refund_amount)}</dd></>}
      </dl>
      {changes.length > 0 && (
        <>
          <button
            type="button"
            onClick={() => setOpen(value => !value)}
            aria-expanded={open}
            className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-[#5A453C] hover:underline"
          >
            {open ? 'Hide' : 'Show'} {changes.length} change{changes.length > 1 ? 's' : ''}
            <ChevronDown size={12} className={open ? 'rotate-180' : ''} />
          </button>
          {open && (
            <ul className="mt-2 space-y-1 border-l-2 border-[#EAE4E0] pl-3 text-xs text-[#5A453C]">
              {changes.map((change, index) => (
                <li key={`${correction.id}-${index}`}>
                  <span className="font-semibold">{change.action}{change.name ? ` ${change.name}` : ''}</span>
                  {(change.before || change.after) && (
                    <>
                      : {change.action === 'Removed'
                        ? change.before
                        : change.action === 'Added'
                          ? change.after
                          : `${change.before} → ${change.after}`}
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </li>
  );
}

/* ---------- main component ---------- */
export default function TransactionCorrectionModal({ order, onClose, onSaved }) {
  const orderItems = order.order_items || order.items || [];
  const canEditQuantity = ['Pending Verification', 'Confirmed'].includes(order.status);
  const [items, setItems] = useState(() => orderItems.map((item, index) => ({
    id: item.id,
    product_id: item.product_id || null,
    clientKey: item.id || `${item.product_id || 'item'}-${index}`,
    name: item.product_name || item.name || 'Order item',
    quantity: String(item.quantity ?? 1),
    unit_price: String(item.unit_price ?? 0),
    order_slip_details: getSlipDetails(item.order_slip_details),
    special_instructions: item.special_instructions || '',
    customer_reference_url: item.customer_reference_url || '',
    customer_reference_file: null,
    selected_price_options: item.selected_price_options || null,
  })));
  const [products, setProducts] = useState([]);
  const [productsError, setProductsError] = useState('');
  const [loadingProducts, setLoadingProducts] = useState(true);
  const [selectedProductId, setSelectedProductId] = useState('');
  const [replacingItemKey, setReplacingItemKey] = useState('');
  const [reason, setReason] = useState('');
  const [amountPaidInput, setAmountPaidInput] = useState('0');
  const [amountReceivedTouched, setAmountReceivedTouched] = useState(false);
  const [paymentSchedule, setPaymentSchedule] = useState(() => getDefaultPaymentSchedule(order));
  const [history, setHistory] = useState([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    apiClient.get(`${ORDERS_API_URL}/${order.id}/corrections`)
      .then(response => {
        if (active) setHistory(response.data?.data || []);
      })
      .catch(error => {
        if (active) setHistoryError(
          error.response?.data?.message || error.message || 'Unable to load correction history.'
        );
      })
      .finally(() => {
        if (active) setLoadingHistory(false);
      });

    return () => { active = false; };
  }, [order.id]);

  useEffect(() => {
    let active = true;
    apiClient.get(PRODUCTS_API_URL)
      .then(response => {
        if (active) setProducts(response.data?.data || []);
      })
      .catch(error => {
        if (active) setProductsError(
          error.response?.data?.message || error.message || 'Unable to load products.'
        );
      })
      .finally(() => {
        if (active) setLoadingProducts(false);
      });

    return () => { active = false; };
  }, []);

  // Close on Escape + lock background scroll while the modal is open
  useEffect(() => {
    const onKeyDown = event => { if (event.key === 'Escape' && !saving) onClose(); };
    document.addEventListener('keydown', onKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [onClose, saving]);

  const availableProducts = useMemo(() => {
    const orderType = order.order_type || order.orderType;
    const requiredOrderType = orderType === 'Buy Now' ? 'Pick-up Today' : 'Pre-order';
    const alreadyIncluded = new Set(items.map(item => String(item.product_id || '')).filter(Boolean));
    return products
      .filter(product => (
        product.is_archived !== true
        && product.category !== 'Package'
        && ['Both', requiredOrderType].includes(product.order_type)
        && (product.pricing_mode !== 'variable' || product.price_matrix?.length > 0)
        && (orderType !== 'Pre-Order'
          || product.category === 'Celebration Material'
          || product.has_production_formula === true)
        && !alreadyIncluded.has(String(product.id))
      ))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }, [items, order.orderType, order.order_type, products]);

  const subtotal = useMemo(() => items.reduce((sum, item) => {
    const quantity = Number(item.quantity);
    const price = Number(item.unit_price);
    return sum + (Number.isFinite(quantity) && Number.isFinite(price) ? quantity * price : 0);
  }, 0), [items]);
  const discount = order.discount || {};
  const discountPercentage = Number(discount.percentage);
  const discountAmount = Number.isFinite(discountPercentage) && discountPercentage >= 0
    ? Math.round(subtotal * discountPercentage) / 100
    : Number(discount.amount ?? discount.value ?? 0) || 0;
  const additionalCharge = Number(order.additional_charge ?? order.additionalCharge ?? 0) || 0;
  const correctedTotal = Math.max(0, Math.round((subtotal + additionalCharge - discountAmount) * 100) / 100);
  const originalTotal = Number(order.grand_total ?? order.grandTotal ?? 0);
  const amountReceived = Number(amountPaidInput);
  const previousAmountPaid = Number(order.amount_paid ?? order.amountPaid ?? 0);
  const refundDue = Math.max(0, previousAmountPaid - correctedTotal);
  const isPreOrder = (order.order_type ?? order.orderType) === 'Pre-Order';
  const originalPaymentSchedule = getDefaultPaymentSchedule(order);
  const paymentTargetNow = paymentSchedule === 'pay_at_pickup'
    ? 0
    : paymentSchedule === 'half_now_half_pickup'
      ? Math.ceil(correctedTotal / 2)
      : correctedTotal;
  const amountNeeded = Math.max(0, paymentTargetNow - previousAmountPaid);
  const amountReceivedForCorrection = amountNeeded > 0 ? amountReceived : 0;
  const paymentApplied = Math.min(amountReceivedForCorrection, amountNeeded);
  const recordedAmountPaid = Math.min(previousAmountPaid, correctedTotal) + paymentApplied;
  const isWalkInOrder = (order.source || '').toLowerCase() === 'walk-in';
  const excessReceived = Math.max(0, amountReceivedForCorrection - amountNeeded);
  const changeDue = isWalkInOrder ? excessReceived : 0;
  const amountShort = Math.max(0, amountNeeded - amountReceivedForCorrection);
  const showAmountShort = amountNeeded > 0 && amountReceivedTouched && amountShort > 0;
  const outstandingBalance = Math.max(0, correctedTotal - recordedAmountPaid);
  useEffect(() => {
    if (amountNeeded <= 0) {
      if (amountPaidInput !== '0') setAmountPaidInput('0');
      if (amountReceivedTouched) setAmountReceivedTouched(false);
    }
  }, [amountNeeded, amountPaidInput, amountReceivedTouched]);
  const hasChanges = items.length !== orderItems.length || items.some(item => {
    if (!item.id) return true;
    const original = orderItems.find(value => value.id === item.id);
    return !original || (
      Number(original.quantity) !== Number(item.quantity)
      || JSON.stringify(getSlipDetails(original.order_slip_details))
        !== JSON.stringify(getSlipDetails(item.order_slip_details))
      || (original.special_instructions || '') !== (item.special_instructions || '')
      || (original.customer_reference_url || '') !== (item.customer_reference_url || '')
      || !!item.customer_reference_file
    );
  }) || amountReceivedForCorrection > 0 || paymentSchedule !== originalPaymentSchedule;
  const validAmountPaid = Number.isFinite(amountReceived)
    && amountPaidInput.trim() !== ''
    && amountReceived >= 0
    && amountReceived <= 99999999.99
    && Math.round(amountReceived * 100) / 100 === amountReceived;
  const validItems = items.length > 0 && items.length <= 100 && items.every(item => {
    const quantity = Number(item.quantity);
    const price = Number(item.unit_price);
    const product = products.find(value => String(value.id) === String(item.product_id));
    return item.quantity.trim() !== ''
      && Number.isInteger(quantity)
      && quantity > 0
      && quantity <= 1000000
      && item.unit_price.trim() !== ''
      && Number.isFinite(price)
      && price >= 0
      && Math.round(price * 100) / 100 === price
      && hasCompleteSlip(item, product);
  });
  const reasonValid = reason.trim().length >= 5;

  // Tell the user *why* Save is disabled
  const blocker = !hasChanges
    ? 'Make a change to enable saving.'
    : !validItems
      ? 'Complete the required item fields.'
      : !validAmountPaid
        ? 'Enter a valid amount received.'
        : !reasonValid
          ? 'Add a reason (at least 5 characters).'
          : '';

  const changeItem = (id, field, value) => {
    setItems(current => current.map(item => item.clientKey === id ? { ...item, [field]: value } : item));
  };

  const changeReferenceUrl = (id, value) => {
    setItems(current => current.map(item => item.clientKey === id
      ? { ...item, customer_reference_url: value, customer_reference_file: null }
      : item));
  };

  const changeReferenceFile = (id, file) => {
    setItems(current => current.map(item => item.clientKey === id
      ? { ...item, customer_reference_file: file, customer_reference_url: file ? '' : item.customer_reference_url }
      : item));
  };

  const addProduct = () => {
    const product = availableProducts.find(item => String(item.id) === selectedProductId);
    if (!product) return;
    const price = getCatalogPrice(product);
    setItems(current => [...current, {
      product_id: product.id,
      clientKey: `new-${product.id}-${Date.now()}`,
      name: product.name,
      quantity: '1',
      unit_price: price === null ? '' : String(price),
      order_slip_details: {},
      special_instructions: '',
      customer_reference_url: '',
      customer_reference_file: null,
      selected_price_options: {},
    }]);
    setSelectedProductId('');
  };

  const removeItem = (clientKey) => {
    setItems(current => current.filter(item => item.clientKey !== clientKey));
  };

  const replaceItem = (clientKey, productId) => {
    const product = products.find(item => String(item.id) === productId);
    if (!product) return;
    const price = getCatalogPrice(product);
    setItems(current => current.map(item => item.clientKey === clientKey ? {
      product_id: product.id,
      clientKey: `new-${product.id}-${Date.now()}`,
      name: product.name,
      quantity: item.quantity,
      unit_price: price === null ? '' : String(price),
      order_slip_details: {},
      special_instructions: '',
      customer_reference_url: '',
      customer_reference_file: null,
      selected_price_options: {},
    } : item));
    setReplacingItemKey('');
  };

  const changeSlipField = (item, label, value, isArrayField) => {
    const context = getSlipContext(item);
    const normalizedValue = isArrayField
      ? Array.isArray(value)
        ? value
        : value.split('\n').map(entry => entry.trim()).filter(Boolean)
      : value;
    const values = { ...context.values, [label]: normalizedValue };
    const details = context.path
      ? { ...getSlipDetails(item.order_slip_details), [context.path]: values }
      : values;
    changeItem(item.clientKey, 'order_slip_details', details);
  };

  const changePriceOption = (item, product, groupName, value) => {
    const options = { ...(item.selected_price_options || {}), [groupName]: value };
    const price = getCatalogPrice(product, options);
    setItems(current => current.map(currentItem => currentItem.clientKey === item.clientKey
      ? {
        ...currentItem,
        selected_price_options: options,
        unit_price: price === null ? '' : String(price),
      }
      : currentItem));
  };

  const submitCorrection = async (event) => {
    event.preventDefault();
    setSaveError('');
    setSaving(true);
    try {
      const correctedItems = [];
      for (const item of items) {
        let referenceUrl = item.customer_reference_url;
        if (item.customer_reference_file) {
          referenceUrl = await uploadImageFile(item.customer_reference_file);
          setItems(current => current.map(currentItem => currentItem.clientKey === item.clientKey
            ? { ...currentItem, customer_reference_url: referenceUrl, customer_reference_file: null }
            : currentItem));
        }
        correctedItems.push({
          ...(item.id ? { id: item.id } : { product_id: item.product_id }),
          quantity: Number(item.quantity),
          order_slip_details: getSlipDetails(item.order_slip_details),
          special_instructions: item.special_instructions,
          customer_reference_url: referenceUrl,
          ...(!item.id ? { selected_price_options: item.selected_price_options } : {}),
        });
      }
      const response = await apiClient.post(`${ORDERS_API_URL}/${order.id}/corrections`, {
        reason,
        items: correctedItems,
        amount_received: amountReceivedForCorrection,
        payment_schedule: paymentSchedule,
      });
      await onSaved(response.data?.data);
      onClose();
    } catch (error) {
      setSaveError(error.response?.data?.message || error.message || 'Unable to save this correction.');
    } finally {
      setSaving(false);
    }
  };

  const wasCorrected = order.corrected_at || order.correctedAt;

  return (
    <div
      className="fixed inset-0 z-[150] flex items-end justify-center bg-[#1F1108]/65 sm:items-center sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="transaction-correction-title"
    >
      {/* Bottom sheet on mobile, centered dialog on ≥ sm */}
      <div className="flex h-[100dvh] w-full max-w-6xl flex-col overflow-hidden bg-white shadow-2xl sm:h-auto sm:max-h-[94dvh] sm:rounded-2xl">
        {/* Header */}
        <header className="flex items-start justify-between gap-3 border-b border-[#EAE4E0] px-4 py-3 sm:px-6 sm:py-4">
          <div className="min-w-0">
            <h2 id="transaction-correction-title" className="text-lg font-bold text-[#3B1F0A]">Correct transaction</h2>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-[#8A7264]">
              <span>Order #{order.order_number || order.id}</span>
              {order.status && <Badge>{order.status}</Badge>}
              {wasCorrected && <Badge tone="error">Previously corrected</Badge>}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close correction dialog"
            className="-mr-2 inline-flex min-h-10 min-w-10 items-center justify-center rounded-full text-[#5A453C] hover:bg-[#F5EFEB]"
          >
            <X size={20} />
          </button>
        </header>

        <form onSubmit={submitCorrection} className="flex min-h-0 flex-1 flex-col">
          {/* Scrollable body */}
          <div className="min-h-0 flex-1 overflow-y-auto bg-[#FDFBF9]">
            <div className="grid gap-5 p-4 sm:p-6 xl:grid-cols-[minmax(0,1.6fr)_minmax(21rem,1fr)] xl:items-start xl:gap-6">
              {/* LEFT: items */}
              <div className="space-y-4">
                <div className="flex gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                  <AlertTriangle size={18} className="mt-0.5 shrink-0" />
                  <div>
                    <p className="font-semibold">Corrections are logged; the original transaction is kept.</p>
                    <p className="mt-0.5 text-xs sm:text-sm">
                      {canEditQuantity
                        ? 'Prices are fixed to Product Management and cannot be edited here.'
                        : 'Items can only be corrected while the order is Pending Verification or Confirmed.'}
                    </p>
                  </div>
                </div>

                <section aria-labelledby="items-heading" className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 id="items-heading" className="flex items-center gap-2 text-sm font-bold text-[#3B1F0A]">
                      Items <Badge>{items.length}</Badge>
                    </h3>
                  </div>

                  {/* Add product toolbar */}
                  <div className="flex flex-col gap-2 rounded-xl border border-dashed border-[#DED4CC] bg-white p-3 sm:flex-row">
                    <select
                      value={selectedProductId}
                      onChange={event => setSelectedProductId(event.target.value)}
                      disabled={!canEditQuantity || loadingProducts || availableProducts.length === 0}
                      aria-label="Select a product to add"
                      className="min-h-10 min-w-0 flex-1 rounded-lg border border-[#DED4CC] bg-white px-3 text-sm disabled:bg-slate-100"
                    >
                      <option value="">{loadingProducts ? 'Loading products…' : 'Choose a product to add…'}</option>
                      {availableProducts.map(product => (
                        <option key={product.id} value={product.id}>
                          {product.name} — {product.pricing_mode === 'variable' ? 'Variable price' : formatPeso(product.price)}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={addProduct}
                      disabled={!canEditQuantity || !selectedProductId || loadingProducts || items.length >= 100}
                      className="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-lg bg-[#3B1F0A] px-4 text-sm font-semibold text-white hover:bg-[#5A453C] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Plus size={16} /> Add item
                    </button>
                  </div>
                  {productsError && <p role="alert" className="text-sm text-red-700">{productsError}</p>}
                  {!loadingProducts && !productsError && availableProducts.length === 0 && (
                    <p className="text-xs text-[#8A7264]">No other eligible products for this order type. Packages and bundles are excluded.</p>
                  )}

                  {items.length === 0 && (
                    <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
                      Add at least one product before saving.
                    </p>
                  )}

                  <ul className="space-y-3">
                    {items.map(item => {
                      const product = products.find(value => String(value.id) === String(item.product_id));
                      return (
                        <ItemCard
                          key={item.clientKey}
                          item={item}
                          original={orderItems.find(value => value.id === item.id)}
                          product={product}
                          availableProducts={availableProducts}
                          canEdit={canEditQuantity}
                          replacing={replacingItemKey === item.clientKey}
                          onChange={(field, value) => changeItem(item.clientKey, field, value)}
                          onChangeReferenceUrl={value => changeReferenceUrl(item.clientKey, value)}
                          onChangeReferenceFile={file => changeReferenceFile(item.clientKey, file)}
                          onChangePriceOption={(group, value) => changePriceOption(item, product, group, value)}
                          onChangeSlip={(label, value, isArray) => changeSlipField(item, label, value, isArray)}
                          onToggleReplace={() => setReplacingItemKey(current => current === item.clientKey ? '' : item.clientKey)}
                          onReplace={productId => replaceItem(item.clientKey, productId)}
                          onRemove={() => removeItem(item.clientKey)}
                        />
                      );
                    })}
                  </ul>
                </section>
              </div>

              {/* RIGHT: payment, summary, reason, history */}
              <aside className="space-y-4 xl:sticky xl:top-0">
                <section className="space-y-4 rounded-xl border border-[#EAE4E0] bg-white p-4">
                  <h3 className="text-sm font-bold text-[#3B1F0A]">Payment & summary</h3>

                  {isPreOrder && (
                    <fieldset className="space-y-2">
                      <legend className={labelCls}>Payment schedule</legend>
                      <div className="grid grid-cols-3 gap-2">
                        {[
                          ['pay_now', 'Full payment now'],
                          ['pay_at_pickup', 'Full payment at pickup'],
                          ['half_now_half_pickup', '50% now, 50% at pickup'],
                        ].map(([value, label]) => (
                          <button
                            key={value}
                            type="button"
                            aria-pressed={paymentSchedule === value}
                            onClick={() => setPaymentSchedule(value)}
                            className={`min-h-14 min-w-0 rounded-lg border px-2 py-2 text-center text-xs font-semibold leading-tight sm:text-sm ${paymentSchedule === value ? 'border-[#5A453C] bg-[#F5EFEB] text-[#3B1F0A]' : 'border-[#DED4CC] text-[#5A453C] hover:bg-[#FAF7F4]'}`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </fieldset>
                  )}

                  {amountNeeded > 0 && (
                    <label className={labelCls}>
                      {isWalkInOrder ? 'Cash received now (₱)' : 'Verified payment received now (₱)'}
                      <input
                        type="number"
                        min="0"
                        max="99999999.99"
                        step="0.01"
                        inputMode="decimal"
                        value={amountPaidInput}
                        onChange={event => {
                          setAmountPaidInput(event.target.value);
                          setAmountReceivedTouched(true);
                        }}
                        aria-invalid={showAmountShort}
                        aria-describedby={showAmountShort ? 'amount-received-shortfall' : undefined}
                        className={`${inputCls} ${showAmountShort ? '!border-red-500 focus:!border-red-500 focus:!ring-red-500/20' : ''}`}
                      />
                      {showAmountShort && (
                        <span id="amount-received-shortfall" role="status" className="mt-1 block rounded-lg bg-red-50 px-3 py-2 text-xs font-semibold text-red-700">
                          Short by {formatPeso(amountShort)}.
                        </span>
                      )}
                      {changeDue > 0 && (
                        <span className="mt-1 block rounded-lg bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800">
                          Change due: {formatPeso(changeDue)}. This amount is not included in the recorded payment.
                        </span>
                      )}
                      {!isWalkInOrder && excessReceived > 0 && (
                        <span className="mt-1 block rounded-lg bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800">
                          Only the amount due is recorded. Handle any excess online payment separately.
                        </span>
                      )}
                    </label>
                  )}

                  <div className="space-y-1.5 rounded-lg bg-[#FAF7F4] p-3">
                    <SummaryRow label="Original total" value={formatPeso(originalTotal)} muted />
                    <SummaryRow label="Corrected total" value={formatPeso(correctedTotal)} strong />
                    <SummaryRow
                      label="Payment plan"
                      value={paymentSchedule === 'pay_at_pickup'
                        ? 'Pay at pickup'
                        : paymentSchedule === 'half_now_half_pickup'
                          ? 'Half now, half at pickup'
                          : 'Pay now'}
                      muted
                    />
                    <div className="my-1 border-t border-[#EAE4E0]" />
                    {amountNeeded > 0 && <SummaryRow label={paymentSchedule === 'half_now_half_pickup' ? 'Additional deposit due now' : 'Amount due now'} value={formatPeso(amountNeeded)} />}
                    <SummaryRow label="Recorded payment" value={formatPeso(recordedAmountPaid)} />
                    <SummaryRow label={paymentSchedule === 'pay_at_pickup' || paymentSchedule === 'half_now_half_pickup' ? 'Balance due at pickup' : 'Remaining balance'} value={formatPeso(outstandingBalance)} strong={outstandingBalance > 0} />
                    {refundDue > 0 && <SummaryRow label="Refund to issue" value={formatPeso(refundDue)} strong />}
                  </div>

                  {refundDue > 0 && (
                    <p className="rounded-lg bg-blue-50 px-3 py-2 text-xs font-medium text-blue-800">
                      Refund {formatPeso(refundDue)} to the customer because the corrected total is lower than the amount already paid.
                    </p>
                  )}

                  <label className={labelCls}>
                    Reason for correction <span className="text-red-600">*</span>
                    <textarea
                      value={reason}
                      onChange={event => setReason(event.target.value)}
                      maxLength={500}
                      minLength={5}
                      required
                      rows={3}
                      placeholder="e.g. Wrong product recorded; verified against the receipt."
                      className={`${inputCls} resize-y`}
                    />
                    <span className="mt-1 block text-right text-[11px] font-normal text-[#8A7264]">{reason.length}/500</span>
                  </label>
                </section>

                {/* History: collapsed by default */}
                <section className="rounded-xl border border-[#EAE4E0] bg-white px-4 py-2">
                  <Accordion
                    title="Correction history"
                    icon={<Clock3 size={16} />}
                    badge={!loadingHistory && !historyError && <Badge>{history.length}</Badge>}
                    open={historyOpen}
                    onToggle={() => setHistoryOpen(open => !open)}
                  >
                    {loadingHistory ? (
                      <p className="pb-2 text-sm text-[#8A7264]">Loading history…</p>
                    ) : historyError ? (
                      <p role="alert" className="pb-2 text-sm text-red-700">{historyError}</p>
                    ) : history.length === 0 ? (
                      <p className="pb-2 text-sm text-[#8A7264]">No corrections recorded for this transaction.</p>
                    ) : (
                      <ol className="max-h-80 space-y-3 overflow-y-auto pb-2 pr-1">
                        {history.map(correction => <HistoryEntry key={correction.id} correction={correction} />)}
                      </ol>
                    )}
                  </Accordion>
                </section>
              </aside>
            </div>
          </div>

          {/* Sticky footer */}
          <footer className="border-t border-[#EAE4E0] bg-white px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6">
            {saveError && (
              <p role="alert" className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{saveError}</p>
            )}
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-baseline justify-between gap-4 sm:block">
                <div>
                  <p className="text-xs text-[#8A7264]">Corrected total</p>
                  <p className="text-base font-bold tabular-nums text-[#3B1F0A]">
                    {formatPeso(correctedTotal)}
                    {correctedTotal !== originalTotal && (
                      <span className="ml-2 text-xs font-normal text-[#8A7264]">was {formatPeso(originalTotal)}</span>
                    )}
                  </p>
                </div>
                {blocker && <p className="text-xs text-[#8A7264] sm:mt-1">{blocker}</p>}
              </div>
              <div className="grid grid-cols-2 gap-2 sm:flex">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={saving}
                  className="min-h-11 rounded-xl border border-[#DED4CC] px-5 text-sm font-semibold text-[#5A453C] hover:bg-[#F5EFEB] disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving || !!blocker}
                  className="min-h-11 rounded-xl bg-[#3B1F0A] px-5 text-sm font-semibold text-white hover:bg-[#5A453C] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {saving ? 'Uploading & saving…' : 'Save correction'}
                </button>
              </div>
            </div>
          </footer>
        </form>
      </div>
    </div>
  );
}
