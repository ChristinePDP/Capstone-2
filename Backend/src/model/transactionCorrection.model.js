import { getSupabase } from '../config/supabase.js';

const TransactionCorrectionModel = {
  async findByOrderId(orderId) {
    const { data, error } = await getSupabase()
      .from('transaction_corrections')
      .select('id, actor_id, reason, original_snapshot, corrected_snapshot, refund_amount, created_at, admins(name)')
      .eq('order_id', orderId)
      .order('created_at', { ascending: false });

    if (error) throw error;
    return data || [];
  },
};

export { TransactionCorrectionModel };
