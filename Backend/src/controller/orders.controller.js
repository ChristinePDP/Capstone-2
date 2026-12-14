// backend/controllers/orders.controller.js
import { OrdersService } from '../services/orders.service.js';

const OrdersController = {
  // GET /api/inventory/orders
  async getAllOrders(req, res, next) {
    try {
      const orders = await OrdersService.getAllOrders();
      return res.status(200).json({ success: true, data: orders });
    } catch (err) {
      next(err);
    }
  },

  // GET /api/inventory/orders/:id
  async getOrderById(req, res, next) {
    try {
      const { id } = req.params;
      const order = await OrdersService.getOrderById(id);
      return res.status(200).json({ success: true, data: order });
    } catch (err) {
      next(err);
    }
  },

  async getTransactionCorrections(req, res, next) {
    try {
      const corrections = await OrdersService.getTransactionCorrections(req.params.id);
      return res.status(200).json({ success: true, data: corrections });
    } catch (err) {
      next(err);
    }
  },

  async correctTransaction(req, res, next) {
    try {
      const result = await OrdersService.correctTransaction(
        req.params.id,
        req.body || {},
        req.admin?.id
      );
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  },

  async getPaymentProof(req, res, next) {
    try {
      const image = await OrdersService.getPaymentProof(req.params.id);
      const cacheControl = 'private, max-age=28800, must-revalidate';

      if (req.headers['if-none-match'] === image.etag) {
        res.set('ETag', image.etag);
        res.set('Cache-Control', cacheControl);
        return res.status(304).end();
      }

      res.set('Content-Type', image.contentType);
      res.set('Cache-Control', cacheControl);
      res.set('ETag', image.etag);
      return res.status(200).send(image.body);
    } catch (err) {
      next(err);
    }
  },

  async getPendingCelebrationMaterialRestock(_req, res, next) {
    try {
      const materials = await OrdersService.getPendingCelebrationMaterialRestock();
      return res.status(200).json({ success: true, data: materials });
    } catch (err) {
      next(err);
    }
  },

  // PATCH /api/inventory/orders/:id/status
  // Body: { "status": "Completed" }
  async updateOrderStatus(req, res, next) {
    try {
      const { id } = req.params;
      const { status } = req.body;

      if (!status) {
        return res.status(400).json({ success: false, message: 'status is required' });
      }

      const updatedOrder = await OrdersService.changeOrderStatus(id, status);
      return res.status(200).json({ success: true, data: updatedOrder });
    } catch (err) {
      next(err);
    }
  },

  async acceptPayment(req, res, next) {
    try {
      const order = await OrdersService.verifyPayment(req.params.id, true, req.admin?.id);
      if (!order) return res.status(409).json({ success: false, message: 'Order is no longer pending verification.' });
      return res.json({ success: true, data: order });
    } catch (err) { next(err); }
  },

  async rejectPayment(req, res, next) {
    try {
      const order = await OrdersService.verifyPayment(req.params.id, false, req.admin?.id);
      if (!order) return res.status(409).json({ success: false, message: 'Order is no longer pending verification.' });
      return res.json({ success: true, data: order });
    } catch (err) { next(err); }
  },
};

export { OrdersController };