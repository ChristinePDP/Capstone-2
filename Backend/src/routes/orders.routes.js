// backend/routes/orders.routes.js
import { Router } from 'express';
import { OrdersController } from '../controller/orders.controller.js';
import { authMiddlewareJwt, requireAnyRole, requireRole } from '../middleware/auth.middleware.js';

const router = Router();

router.use(authMiddlewareJwt);
router.use(requireAnyRole(['admin', 'cashier']));

// GET  /api/inventory/orders          -> lahat ng orders
router.get('/', OrdersController.getAllOrders);

router.get('/pending-celebration-materials', OrdersController.getPendingCelebrationMaterialRestock);

router.get('/:id/payment-proof', OrdersController.getPaymentProof);
router.get('/:id/corrections', requireRole('admin'), OrdersController.getTransactionCorrections);
router.post('/:id/corrections', requireRole('admin'), OrdersController.correctTransaction);

// GET  /api/inventory/orders/:id      -> isang order (with customer + items)
router.get('/:id', OrdersController.getOrderById);

// PATCH /api/inventory/orders/:id/status  -> i-edit ang status
router.patch('/:id/status', OrdersController.updateOrderStatus);
router.post('/:id/payment/accept', OrdersController.acceptPayment);
router.post('/:id/payment/reject', OrdersController.rejectPayment);

export default router;