import { useState } from 'react';
import { Calendar, Search, ChevronLeft, ChevronRight } from 'lucide-react';
import { Badge, Button, Table, Tr, Td, Skeleton, EmptyState, ErrorState } from '../ui';
import QrScanner from './QrScanner';
import { formatCount } from '../../utils/numberGuards';

const ORDER_STATUSES = ['All', 'Pending Verification', 'Confirmed', 'Ready', 'Completed', 'Cancelled'];
const PER_PAGE = 8;

function fmt(n) {
  return '₱' + Number(n).toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function formatDate(d) {
  if (!d) return null;
  const date = new Date(`${d}T00:00:00`);
  if (isNaN(date)) return d;
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}
function formatTime(t) {
  if (!t) return null;
  const [h, m] = String(t).split(':');
  const hour = Number(h);
  if (isNaN(hour)) return t;
  const period = hour >= 12 ? 'PM' : 'AM';
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${hour12}:${m} ${period}`;
}
function statusVariant(s) {
  return { 'Pending Verification': 'pending', Confirmed: 'confirmed', Ready: 'ready', Completed: 'completed', Cancelled: 'cancelled' }[s] || 'default';
}
function sourceLabel(order) {
  const placedByAdmin = order.placedByAdmin || order.placed_by_admin;
  if (placedByAdmin) return 'Walk-in';
  const source = order.source || order.order_source;
  if (!source) return null;
  return source === 'online' ? 'Online' : source.charAt(0).toUpperCase() + source.slice(1);
}
// Shows "-" ONLY when there's truly no name anywhere — not for every
// walk-in order across the board.
//
// Many walk-in orders don't get their own customer record; they're all
// linked to ONE shared generic "Walk-in Customer" row in the customers
// table. When staff DOES type in the actual customer's name for a
// specific walk-in transaction, that name is saved on the ORDER itself
// (customerName / customer_name) — not on that shared customer record.
// The old version only ever checked customer.name, so it showed "-" for
// every walk-in order regardless of whether a real name was typed in.
// This now checks the order-level name FIRST, and only falls back to
// the shared customer record (then "-") when the order itself has none.
//
// NOTE: if your actual field for this is named differently than
// order.customerName / order.customer_name, update the two lookups below.
function displayName(order, customer) {
  const isPlaceholder = (n) => !n || /^walk-in customer$/i.test(n);

  const orderName = String(order?.customerName || order?.customer_name || '').trim();
  if (!isPlaceholder(orderName)) return orderName;

  const customerName = String(customer?.name || '').trim();
  if (!isPlaceholder(customerName)) return customerName;

  return '-';
}
// Shows "-" instead of a placeholder phone number like "00000000000".
function displayPhone(customer) {
  const phone = String(customer.phone || '').trim();
  if (!phone || /^0+$/.test(phone)) return '-';
  return phone;
}
// Stacks the order source (Online / Walk-in) above the order type
// (Pre-Order / Buy Now) label so both live together in one cell.
// No badge background, no color — plain text — and never wraps to a
// second line.
function TypeCell({ order, orderType }) {
  const label = sourceLabel(order);
  return (
    <div className="flex flex-col gap-1 items-start whitespace-nowrap">
      {label && (
        <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wide whitespace-nowrap">{label}</span>
      )}
      <span className="text-xs font-semibold text-slate-700 whitespace-nowrap">
        {orderType}
      </span>
    </div>
  );
}
// Single line only: "Fully Paid" or "Deposit: ₱X,XXX.XX" — no color,
// no balance line underneath, and never wraps to a second line.
//
// FIX: hindi na basta `payment_type === 'deposit'` lang ang tinitignan.
// Ang settlement (pag-Complete ng order) ay nagpapa-update ng amount_paid/
// balance sa backend, pero kung sakaling may laganap pang lumang order na
// dumaan sa Completed BAGO pa naitama ang payment_type field (hal. mga
// orders na nasa DB na bago i-deploy ang backend fix), maling "Deposit: ₱X"
// pa rin ang lalabas kahit fully paid na talaga ito. Kaya dito, kung ang
// natitirang balance ay 0 (o wala nang laman), palaging "Fully Paid" na
// ang ipapakita anuman ang laman ng payment_type — ang balance/amount_paid
// mismo (hindi ang label na `payment_type`) ang pinagbabatayan kung talagang
// "Deposit" pa ba dapat ipakita.
function PaymentDisplay({ order }) {
  const amtPaid = order.amountPaid ?? order.amount_paid ?? 0;
  const balance = order.balance ?? order.remainingBalance ?? 0;
  if (Number(balance) > 0) {
    const schedule = order.paymentSchedule || order.payment_schedule;
    const label = schedule === 'pay_at_pickup'
      ? `Pay at pickup: ${fmt(balance)}`
      : schedule === 'half_now_half_pickup'
        || (!schedule && (order.paymentType || order.payment_type) === 'deposit')
        ? `Deposit: ${fmt(amtPaid)}`
        : `Balance due: ${fmt(balance)}`;
    return <p className="text-slate-700 font-semibold text-[13.5px] whitespace-nowrap">{label}</p>;
  }
  return <p className="text-slate-700 font-semibold text-[13.5px] whitespace-nowrap">Fully Paid</p>;
}
// Renders pick-up info as two stacked lines: "Date: ..." and "Time: ...".
function PickupCell({ date, time, timeEnd }) {
  const d = formatDate(date);
  const start = formatTime(time);
  const end = formatTime(timeEnd);
  const timeStr = start ? `${start}${end ? ` – ${end}` : ''}` : '—';
  return (
    <div className="flex flex-col gap-0.5">
      <p className="text-[13px] text-slate-700 font-medium">Date: {d || '—'}</p>
      <p className="text-[13px] text-slate-700 font-medium">Time: {timeStr}</p>
    </div>
  );
}

const COLUMNS = [
  { label: 'Order ID' }, { label: 'Customer' }, { label: 'Type' },
  // FIX: Total Amount ay numero/currency — dapat right-aligned ang column
  // na ito (header + cells) para magka-tugma ang mga digit/decimal
  // pababa sa column, na mas madaling i-scan/i-compare ang mga amount.
  // Text columns (Customer, Type, Payment, Pick-up) ay nananatiling
  // left-aligned (default), at ang Action ay center-aligned na dati pa
  // (compact/symmetrical na element, hindi something na dapat i-scan
  // ayon sa magnitude).
  { label: 'Total Amount', align: 'right' }, { label: 'Payment' }, { label: 'Pick-up / Date' },
  { label: 'Status' }, { label: 'Action', align: 'center' },
];

// ─── INLINE COMPONENTS ────────────────────────────────────────
function SearchBar({ value, onChange, placeholder, className = '' }) {
  return (
    <div className={`relative ${className}`}>
      <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#8A7264]" />
      <input
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full pl-10 pr-3.5 py-3 text-base sm:text-sm border border-[#DED4CC] rounded-xl outline-none focus:border-[#5A453C] bg-white transition-colors placeholder:text-gray-400"
      />
    </div>
  );
}

function Pagination({ page, count, perPage, total, onChange, className = '' }) {
  const maxPage = Math.max(1, Math.ceil(count / perPage));

  const getPages = () => {
    if (maxPage <= 5) {
      return Array.from({ length: maxPage }, (_, i) => i + 1);
    }
    if (page <= 3) {
      return [1, 2, 3, '...', maxPage];
    }
    if (page >= maxPage - 2) {
      return [1, '...', maxPage - 2, maxPage - 1, maxPage];
    }
    return [1, '...', page, '...', maxPage];
  };

  const start = count === 0 ? 0 : (page - 1) * perPage + 1;
  const end = Math.min(page * perPage, count);

  return (
    <div className={`flex flex-wrap items-center justify-between gap-4 text-sm ${className}`}>
      <div className="text-slate-500 text-xs">
        Showing <span className="font-medium text-slate-700">{start}</span> to <span className="font-medium text-slate-700">{end}</span> of <span className="font-medium text-slate-700">{count}</span> {total}
      </div>
      <div className="flex items-center gap-1">
        <button
          disabled={page === 1}
          onClick={() => onChange(page - 1)}
          className="p-2 rounded-lg text-slate-500 hover:bg-slate-100 disabled:opacity-50 disabled:hover:bg-transparent transition-colors"
        >
          <ChevronLeft size={16} />
        </button>
        {getPages().map((p, i) => (
          <button
            key={i}
            disabled={p === '...'}
            onClick={() => p !== '...' && onChange(p)}
            className={`min-w-[36px] h-9 px-2 rounded-lg flex items-center justify-center text-xs font-medium transition-colors ${
              p === page
                ? 'bg-[#3B1F0A] text-white'
                : p === '...'
                ? 'text-slate-400 cursor-default'
                : 'text-[#8A7264] hover:bg-[#F5EFEB] hover:text-[#3B1F0A]'
            }`}
          >
            {p}
          </button>
        ))}
        <button
          disabled={page === maxPage}
          onClick={() => onChange(page + 1)}
          className="p-2 rounded-lg text-slate-500 hover:bg-slate-100 disabled:opacity-50 disabled:hover:bg-transparent transition-colors"
        >
          <ChevronRight size={16} />
        </button>
      </div>
    </div>
  );
}
// ─────────────────────────────────────────────────────────────

// ─── ORDERS ───────────────────────────────────────────────────
// The listing itself: toolbar (search/filter/scan), mobile cards,
// desktop table, and pagination. Tells the parent when a row is
// picked via onViewOrder, and when a status changes via onStatusChange.
export default function Orders({ orders, loading, error, onRetry, onViewOrder, onStatusChange }) {
  const [statusFilter, setStatusFilter] = useState('All');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);

  const filtered = orders.filter(o => {
    const statusOk = statusFilter === 'All' || o.status === statusFilter;
    const name     = (o.customer || o.customers)?.name || '';
    const ordNum   = o.order_number || o.id || '';
    // FIX: i-normalize ang parehong side bago ikumpara — i-trim ang search
    // input at alisin ang "#" prefix sa dulo, dahil sa table/card ipinapakita
    // ang order number bilang "#ORD-2632" pero ang aktwal na order_number/id
    // field ay walang "#". Dati, kapag na-type o na-copy ng user ang buong
    // "#ORD-2632" (kasama ang "#"), hindi ito nagma-match kahit tama ang
    // order number, dahil wala talagang "#" sa ordNum kaya laging fail ang
    // .includes() check.
    const query = search.trim().toLowerCase().replace(/^#/, '');
    const searchOk = !query
      || name.toLowerCase().includes(query)
      || String(ordNum).toLowerCase().replace(/^#/, '').includes(query);
    return statusOk && searchOk;
  });

  const pageSize = PER_PAGE;
  const maxPage = Math.max(1, Math.ceil(filtered.length / pageSize));
  const visiblePage = Math.min(page, maxPage);
  const paged = filtered.slice((visiblePage - 1) * pageSize, visiblePage * pageSize);
  // Background refreshes keep the current list on screen; the loading state only
  // replaces it on the very first load (no flicker, no scroll jump).
  const showLoading = loading && orders.length === 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:gap-6">
        <SearchBar value={search} onChange={v => { setSearch(v); setPage(1); }} placeholder="Search order or customer..." className="w-full lg:w-64 lg:shrink-0" />

        <div className="flex w-full lg:flex-1 justify-between lg:justify-start gap-5 sm:gap-7 lg:gap-6 overflow-x-auto overflow-y-hidden scrollbar-hide border-b border-[#EAE4E0] lg:border-b-0">
          {ORDER_STATUSES.map(status => {
            const active = statusFilter === status;
            return (
              <button
                key={status}
                onClick={() => { setStatusFilter(status); setPage(1); }}
                className={`relative shrink-0 pb-3 text-sm font-semibold tracking-wide whitespace-nowrap transition-colors ${
                  active
                    ? 'text-[#3B1F0A]'
                    : 'text-[#8A7264] hover:text-[#3B1F0A]'
                }`}
              >
                {status}
                {active && (
                  <span className="absolute left-0 right-0 -bottom-px h-[2px] bg-[#3B1F0A] rounded-full" />
                )}
              </button>
            );
          })}
        </div>

        <QrScanner orders={orders} onStatusChange={onStatusChange} onViewOrder={onViewOrder} />
      </div>

      <div className="lg:hidden">
        {showLoading ? (
          <div role="status" aria-label="Loading orders" aria-live="polite" className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,21rem),1fr))] gap-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="rounded-2xl border border-[#EAE4E0] bg-white p-4 shadow-sm space-y-4">
                <div className="flex justify-between gap-4"><div className="flex-1 space-y-2"><Skeleton w="w-20" h="h-3" /><Skeleton w="w-2/3" h="h-4" /><Skeleton w="w-1/3" h="h-3" /></div><Skeleton w="w-20" h="h-6" className="rounded-full" /></div>
                <Skeleton h="h-16" className="rounded-xl" />
                <div className="flex justify-between border-t border-[#EAE4E0] pt-3"><div className="space-y-2"><Skeleton w="w-12" h="h-3" /><Skeleton w="w-20" h="h-5" /></div><Skeleton w="w-28" h="h-10" className="rounded-xl" /></div>
              </div>
            ))}
          </div>
        ) : paged.length ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,21rem),1fr))] gap-4">
            {paged.map(order => {
              const customer   = order.customer   || order.customers || {};
              const grandTotal = order.grandTotal || order.grand_total || 0;
              const orderType  = order.orderType  || order.order_type  || order.type;
              const pickupDate = order.pickupDate || order.pickup_date;
              const pickupTime = order.pickupTime || order.pickup_time;
              const pickupTimeEnd = order.pickupTimeEnd || order.pickup_time_end;
              const orderId    = order.order_number || order.id;
              const items      = order.items      || order.order_items || [];
              const isCorrected = Boolean(order.corrected_at || order.correctedAt);
              return (
                <div key={order.id} className="bg-white rounded-2xl border border-[#EAE4E0] shadow-sm p-4 flex flex-col gap-3.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p className="text-xs font-semibold text-[#8A7264] truncate">#{orderId}</p>
                        {isCorrected && (
                          <span className="rounded-full bg-red-50 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-red-700">
                            Corrected
                          </span>
                        )}
                      </div>
                      <p className="font-bold text-[#3B1F0A] text-base leading-tight truncate">{displayName(order, customer)}</p>
                      <p className="text-[13px] text-[#8A7264]">{displayPhone(customer)}</p>
                    </div>
                    <Badge variant={statusVariant(order.status)} className="font-semibold px-2.5 py-1 text-xs shadow-none shrink-0">
                      {order.status}
                    </Badge>
                  </div>
                  <div className="rounded-xl bg-[#FAF7F4] px-3.5 py-3 flex items-start gap-3">
                    <Calendar size={18} className="text-[#8A7264] mt-0.5 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-[15px] font-bold text-[#3B1F0A] leading-snug">{formatDate(pickupDate) || '—'}</p>
                      {formatTime(pickupTime) && (
                        <p className="text-sm font-medium text-[#5A453C]">
                          {formatTime(pickupTime)}{formatTime(pickupTimeEnd) ? ` – ${formatTime(pickupTimeEnd)}` : ''}
                        </p>
                      )}
                      <p className="text-[13px] text-[#8A7264] mt-0.5">
                        {[sourceLabel(order), orderType].filter(Boolean).join(' • ')}
                      </p>
                    </div>
                  </div>
                  {items.length > 0 && (
                    <div className="space-y-1.5">
                      {items.slice(0, 3).map((item, i) => (
                        <div key={i} className="flex justify-between gap-3 text-sm text-[#3B1F0A]">
                          <span className="truncate">{item.name || item.product_name}</span>
                          <span className="text-[#8A7264] font-semibold shrink-0 tabular-nums">×{formatCount(item.qty || item.quantity)}</span>
                        </div>
                      ))}
                      {items.length > 3 && (
                        <p className="text-[13px] font-medium text-[#8A7264]">+{items.length - 3} more item(s)</p>
                      )}
                    </div>
                  )}
                  <div className="flex flex-wrap items-end justify-between border-t border-[#EAE4E0] pt-3.5 mt-auto gap-x-3 gap-y-2.5">
                    <div className="min-w-[9.5rem] flex-1">
                      <p className="text-xs text-[#8A7264]">Total</p>
                      <p className="text-lg font-bold text-[#3B1F0A] leading-tight tabular-nums">{fmt(grandTotal)}</p>
                      <PaymentDisplay order={order} />
                    </div>
                    <button type="button" onClick={() => onViewOrder(order)}
                      className="shrink-0 ml-auto min-h-[44px] px-5 rounded-xl border border-[#D9C2B0] bg-[#F1E4D8] text-sm font-semibold text-[#3B1F0A] hover:bg-[#EAD8C8] active:bg-[#E2CDBB] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5A453C] focus-visible:ring-offset-2">
                      More Details
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          error && orders.length === 0
            ? <ErrorState description={error} onRetry={onRetry} />
            : <EmptyState title={search || statusFilter !== 'All' ? 'No matching orders' : 'No orders yet'} description={search || statusFilter !== 'All' ? 'Change the search or status filter to see more orders.' : 'New customer orders will appear here.'} />
        )}
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm px-4 py-3 mt-4">
          <Pagination page={visiblePage} count={filtered.length} perPage={pageSize} total="Orders" onChange={setPage} />
        </div>
      </div>

      <div className="hidden lg:block bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
        <Table columns={COLUMNS} fixedLayout className="[&_td]:py-2 [&_th]:py-2">
          {showLoading ? (
            Array.from({ length: 6 }).map((_, row) => (
              <Tr key={`orders-skeleton-${row}`}>
                {Array.from({ length: 8 }).map((__, col) => <Td key={col}><Skeleton w={col === 1 ? 'w-36' : col === 7 ? 'w-20' : 'w-16'} /></Td>)}
              </Tr>
            ))
          ) : paged.map(order => {
            const customer   = order.customer || order.customers || {};
            const grandTotal = order.grandTotal || order.grand_total || 0;
            const orderType  = order.orderType  || order.order_type  || order.type;
            const pickupDate = order.pickupDate || order.pickup_date;
            const pickupTime = order.pickupTime || order.pickup_time;
            const pickupTimeEnd = order.pickupTimeEnd || order.pickup_time_end;
            const orderId    = order.order_number || order.id;
            const isCorrected = Boolean(order.corrected_at || order.correctedAt);
            return (
              <Tr key={order.id} className="hover:bg-slate-50 transition-colors border-b border-slate-100">
                <Td className="text-[12px] font-medium text-slate-500 whitespace-nowrap">
                  <div className="flex flex-col items-start gap-1">
                    <span>#{orderId}</span>
                    {isCorrected && (
                      <span className="rounded-full bg-red-50 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-red-700">
                        Corrected
                      </span>
                    )}
                  </div>
                </Td>
                <Td className="min-w-0 max-w-0">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <p className="truncate font-semibold text-slate-900 text-[14px]" title={displayName(order, customer)}>{displayName(order, customer)}</p>
                    <p className="truncate text-[12px] text-slate-500" title={displayPhone(customer)}>{displayPhone(customer)}</p>
                  </div>
                </Td>
                <Td><TypeCell order={order} orderType={orderType} /></Td>
                <Td align="right" className="font-semibold text-slate-900 text-[14px] whitespace-nowrap">{fmt(grandTotal)}</Td>
                <Td><PaymentDisplay order={order} /></Td>
                <Td><PickupCell date={pickupDate} time={pickupTime} timeEnd={pickupTimeEnd} /></Td>
                <Td className="whitespace-nowrap"><Badge variant={statusVariant(order.status)} className="font-medium px-2 py-0.5 text-xs shadow-none whitespace-nowrap">{order.status}</Badge></Td>
                <Td align="center">
                  <Button size="sm" variant="secondary" className="font-semibold border border-[#D9C2B0] bg-[#F1E4D8] text-[#3B1F0A] hover:bg-[#EAD8C8] text-xs px-3 py-1.5"
                    onClick={() => onViewOrder(order)}>
                    More Details
                  </Button>
                </Td>
              </Tr>
            );
          })}
          {!showLoading && !paged.length && (
            <Tr><Td className="py-4" colSpan={8}>{error && orders.length === 0
              ? <ErrorState description={error} onRetry={onRetry} />
              : <EmptyState title={search || statusFilter !== 'All' ? 'No matching orders' : 'No orders yet'} description={search || statusFilter !== 'All' ? 'Change the search or status filter to see more orders.' : 'New customer orders will appear here.'} />}</Td></Tr>
          )}
        </Table>
        <div className="px-4 py-3 border-t border-slate-200">
          <Pagination page={visiblePage} count={filtered.length} perPage={pageSize} total="Orders" onChange={setPage} />
        </div>
      </div>
    </div>
  );
}
