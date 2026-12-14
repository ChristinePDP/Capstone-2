import { 
  getAllProducts,
  createDatabaseProduct, 
  updateDatabaseProduct,
  deleteDatabaseProduct,
  archiveDatabaseProduct,
  uploadImageToProductBucket,
  deleteImageFromBucket,
  cleanOrphanImages,
  getAllEvents,
  getEventById,
  createEvent,
  updateEvent,
  deleteEvent,
  generateEventAds,
  getLiveEventAds,
  getAllBundles,
  getBundleById,
  createBundle,
  updateBundle,
  updateBundleArchiveStatus,
  deleteBundle
} from '../services/productAndEvent.service.js';

import { invalidateLiveEventAdsMemo } from '../services/productAndEvent.service.js';
import { emitRealtimeChange } from '../services/realtime.service.js';

// Cache event lists by filter for 60 seconds.
const EVENTS_CACHE_TTL_MS = 60 * 1000;
const eventsCache = new Map();

const invalidateEventsCache = () => {
  eventsCache.clear();
  invalidateLiveEventAdsMemo();
};

const getCachedEvents = async (activeOnly) => {
  const key = activeOnly ? 'active' : 'all';
  const cached = eventsCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  const data = await getAllEvents({ activeOnly });
  eventsCache.set(key, { data, expiresAt: Date.now() + EVENTS_CACHE_TTL_MS });
  return data;
};

// ============================================================
// PRODUCT CRUD
// ============================================================

export const getProducts = async (req, res) => {
  try {
    const products = await getAllProducts({
      ...req.query,
      // Admin catalog needs both regular and archived rows so its Archives
      // view can filter locally. Public product reads stay archive-filtered.
      archiveOnly: req.path.endsWith('/catalog') ? false : undefined,
    });
    res.status(200).json({
      success: true,
      message: 'Products fetched successfully',
      data: products
    });
  } catch (error) {
    console.error('Fetch Products Error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch products.',
      error: error.message
    });
  }
};

export const addProduct = async (req, res) => {
  console.log('--- ADD PRODUCT ENDPOINT HIT ---');
  console.log('Incoming Payload:', req.body);

  try {
    const productData = req.body;

    if (!productData.name || !productData.price || !productData.category) {
      console.log('Validation Failed: Missing required fields.');
      return res.status(400).json({
        success: false,
        message: 'Name, category, and price are required fields.'
      });
    }

    const savedProduct = await createDatabaseProduct(productData);
    emitRealtimeChange({ table: 'products', event: 'INSERT', recordId: savedProduct.id });
    
    console.log('Product Successfully Saved:', savedProduct);

    res.status(201).json({ 
        success: true, 
        message: 'Product added successfully',
        data: savedProduct 
    });
  } catch (error) {
    console.error('Product Creation Error Caught:', error);
    res.status(500).json({ 
        success: false, 
        message: 'Failed to add product.',
        error: error.message 
    });
  }
};

export const editProduct = async (req, res) => {
  try {
    const { id } = req.params;
    const updatedProduct = await updateDatabaseProduct(id, req.body);
    emitRealtimeChange({ table: 'products', event: 'UPDATE', recordId: id });
    res.status(200).json({ 
      success: true, 
      message: 'Product updated successfully', 
      data: updatedProduct 
    });
  } catch (error) {
    console.error('Product Update Error:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Failed to update product.', 
      error: error.message 
    });
  }
};

export const removeProduct = async (req, res) => {
  try {
    const { id } = req.params;
    const deletedProduct = await deleteDatabaseProduct(id);
    emitRealtimeChange({ table: 'products', event: 'DELETE', recordId: id });
    res.status(200).json({ 
      success: true, 
      message: 'Product deleted successfully', 
      data: deletedProduct 
    });
  } catch (error) {
    console.error('Product Delete Error:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Failed to delete product.', 
      error: error.message 
    });
  }
};

export const setProductArchived = async (req, res) => {
  try {
    const product = await archiveDatabaseProduct(req.params.id, req.body?.archived === true);
    emitRealtimeChange({ table: 'products', event: 'UPDATE', recordId: req.params.id });
    res.status(200).json({ success: true, message: 'Product archive status updated.', data: product });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to update product archive status.', error: error.message });
  }
};

export const uploadProductImage = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No file uploaded' });
    }
    const publicUrl = await uploadImageToProductBucket(req.file);
    res.status(200).json({ success: true, url: publicUrl });
  } catch (error) {
    console.error('Product Image Upload Error:', error);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Failed to upload product image' });
  }
};

// Tinatawag ng frontend kapag may na-upload na image na hindi na gagamitin
// (napalitan, inalis, na-cancel ang modal, o pumalya ang save). Ligtas ito:
// buburahin lang kung galing sa product-images bucket AT walang product/bundle
// na gumagamit pa ng URL.
export const removeUploadedImage = async (req, res) => {
  try {
    const { url } = req.body || {};
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ success: false, message: 'Image url is required.' });
    }
    const result = await deleteImageFromBucket(url);
    res.status(200).json({ success: true, result });
  } catch (error) {
    console.error('Remove Uploaded Image Error:', error);
    res.status(500).json({ success: false, message: 'Failed to remove image.' });
  }
};

// Admin-only (nasa likod ng authMiddlewareJwt). DRY RUN by default.
//   POST /images/cleanup                         -> lista lang ng orphans
//   POST /images/cleanup?dryRun=false            -> aktwal na magbubura
//   POST /images/cleanup?dryRun=false&minAgeHours=48
export const cleanupOrphanImages = async (req, res) => {
  try {
    const dryRun = req.query.dryRun !== 'false';
    const parsedAge = Number(req.query.minAgeHours);
    const minAgeHours = Number.isFinite(parsedAge) && parsedAge >= 0 ? parsedAge : 24;

    const result = await cleanOrphanImages({ dryRun, minAgeHours });
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    console.error('Cleanup Orphan Images Error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// ============================================================
// PROMO BUNDLES CRUD
// ============================================================

export const getBundles = async (req, res) => {
  try {
    const bundles = await getAllBundles(req.query);
    res.status(200).json({
      success: true,
      message: 'Bundles fetched successfully',
      data: bundles
    });
  } catch (error) {
    console.error('Fetch Bundles Error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch bundles.',
      error: error.message
    });
  }
};

export const getBundle = async (req, res) => {
  try {
    const { id } = req.params;
    const bundle = await getBundleById(id);

    if (!bundle) {
      return res.status(404).json({ success: false, message: 'Bundle not found.' });
    }

    res.status(200).json({
      success: true,
      message: 'Bundle fetched successfully',
      data: bundle
    });
  } catch (error) {
    console.error('Fetch Bundle Error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch bundle.',
      error: error.message
    });
  }
};

export const addBundle = async (req, res) => {
  try {
    const bundleData = req.body;
    const isPackage = bundleData.category === 'Package';

    if (!bundleData.bundle_name) {
      return res.status(400).json({
        success: false,
        message: isPackage ? 'Package name is required.' : 'Bundle name is required.'
      });
    }

    if (isPackage) {
      if (bundleData.price === undefined || bundleData.price === null || isNaN(Number(bundleData.price)) || Number(bundleData.price) < 0) {
        return res.status(400).json({
          success: false,
          message: 'A valid package price is required.'
        });
      }
      if (!Array.isArray(bundleData.package_items) || bundleData.package_items.length < 2) {
        return res.status(400).json({
          success: false,
          message: 'Add at least 2 products to this package.'
        });
      }
    } else if (!Array.isArray(bundleData.product_ids) || bundleData.product_ids.length < 2) {
      return res.status(400).json({
        success: false,
        message: 'Pumili ng hindi bababa sa 2 products para sa isang bundle.'
      });
    }

    const savedBundle = await createBundle(bundleData);
    emitRealtimeChange({ table: 'promo_bundles', event: 'INSERT', recordId: savedBundle.id });

    res.status(201).json({
      success: true,
      message: 'Bundle added successfully',
      data: savedBundle
    });
  } catch (error) {
    console.error('Bundle Creation Error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to add bundle.',
      error: error.message
    });
  }
};

export const editBundle = async (req, res) => {
  try {
    const { id } = req.params;
    const bundleData = req.body;
    const isPackage = bundleData.category === 'Package';

    if (isPackage) {
      if (bundleData.package_items && bundleData.package_items.length < 2) {
        return res.status(400).json({
          success: false,
          message: 'Add at least 2 products to this package.'
        });
      }
    } else if (bundleData.product_ids && bundleData.product_ids.length < 2) {
      return res.status(400).json({
        success: false,
        message: 'Pumili ng hindi bababa sa 2 products para sa isang bundle.'
      });
    }

    const updatedBundle = await updateBundle(id, bundleData);

    if (!updatedBundle) {
      return res.status(404).json({
        success: false,
        message: 'Bundle not found. Baka na-delete na ito o mali ang id.'
      });
    }

    emitRealtimeChange({ table: 'promo_bundles', event: 'UPDATE', recordId: id });

    res.status(200).json({
      success: true,
      message: 'Bundle updated successfully',
      data: updatedBundle
    });
  } catch (error) {
    console.error('Bundle Update Error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update bundle.',
      error: error.message
    });
  }
};

export const removeBundle = async (req, res) => {
  try {
    const { id } = req.params;
    const deletedBundle = await deleteBundle(id);

    if (!deletedBundle) {
      // Wala nang row na ma-delete — ibig sabihin nadelete na ito dati
      // (o mali ang id). Itreat na lang natin bilang success dahil ang
      // end state naman na gusto ng user ("wala na yung bundle na 'to")
      // ay nangyari na. Iniiwasan din nito yung infinite retry loop sa
      // frontend na dulot ng generic 500 error.
      return res.status(200).json({
        success: true,
        message: 'Bundle already deleted.',
        data: null
      });
    }

    emitRealtimeChange({ table: 'promo_bundles', event: 'DELETE', recordId: id });

    res.status(200).json({
      success: true,
      message: 'Bundle deleted successfully',
      data: deletedBundle
    });
  } catch (error) {
    console.error('Bundle Delete Error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete bundle.',
      error: error.message
    });
  }
};

export const setBundleArchived = async (req, res) => {
  try {
    const { id } = req.params;
    const archived = req.body?.archived === true;
    const result = await updateBundleArchiveStatus(id, archived);
    if (!result) return res.status(404).json({ success: false, message: 'Package or bundle not found.' });
    emitRealtimeChange({ table: 'promo_bundles', event: 'UPDATE', recordId: id });
    return res.status(200).json({ success: true, data: result });
  } catch (error) {
    console.error('Bundle Archive Error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update archive status.', error: error.message });
  }
};

// ============================================================
// EVENTS CRUD
// ============================================================

export const getEvents = async (req, res) => {
  try {
    const activeOnly = req.query.active === 'true';
    const events = await getCachedEvents(activeOnly);

    res.status(200).json({
      success: true,
      message: 'Events fetched successfully',
      data: events
    });
  } catch (error) {
    console.error('Get Events Error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch events.',
      error: error.message
    });
  }
};

export const getEvent = async (req, res) => {
  try {
    const { id } = req.params;
    const event = await getEventById(id);

    if (!event) {
      return res.status(404).json({ success: false, message: 'Event not found.' });
    }

    res.status(200).json({
      success: true,
      message: 'Event fetched successfully',
      data: event
    });
  } catch (error) {
    console.error('Get Event Error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch event.',
      error: error.message
    });
  }
};

export const addEvent = async (req, res) => {
  console.log('--- ADD EVENT ENDPOINT HIT ---');
  console.log('Incoming Payload:', req.body);

  try {
    const eventData = req.body;

    if (!eventData.event_name || !eventData.event_tag) {
      console.log('Validation Failed: Missing required fields.');
      return res.status(400).json({
        success: false,
        message: 'Event name and event tag are required fields.'
      });
    }

    const savedEvent = await createEvent(eventData);
    invalidateEventsCache();
    emitRealtimeChange({ table: 'occasions', event: 'INSERT', recordId: savedEvent.id });
    console.log('Event Successfully Saved:', savedEvent);

    res.status(201).json({
      success: true,
      message: 'Event added successfully',
      data: savedEvent
    });
  } catch (error) {
    console.error('Event Creation Error Caught:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode === 400 ? error.message : 'Failed to add event.',
      ...(error.statusCode === 400 ? {} : { error: error.message })
    });
  }
};

export const editEvent = async (req, res) => {
  try {
    const { id } = req.params;
    const eventData = req.body;

    const updatedEvent = await updateEvent(id, eventData);
    invalidateEventsCache();
    emitRealtimeChange({ table: 'occasions', event: 'UPDATE', recordId: id });

    res.status(200).json({
      success: true,
      message: 'Event updated successfully',
      data: updatedEvent
    });
  } catch (error) {
    console.error('Event Update Error:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode === 400 ? error.message : 'Failed to update event.',
      ...(error.statusCode === 400 ? {} : { error: error.message })
    });
  }
};

export const removeEvent = async (req, res) => {
  try {
    const { id } = req.params;
    const deletedEvent = await deleteEvent(id);
    invalidateEventsCache();
    emitRealtimeChange({ table: 'occasions', event: 'DELETE', recordId: id });

    res.status(200).json({
      success: true,
      message: 'Event deleted successfully',
      data: deletedEvent
    });
  } catch (error) {
    console.error('Event Delete Error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete event.',
      error: error.message
    });
  }
};

// ============================================================
// ADS GENERATORS
// ============================================================

export const getEventAds = async (req, res) => {
  try {
    // Rule-based na: kinukuwenta mula sa live events + product event tags
    // (hindi na umaasa sa cache/cron).
    const payload = await getLiveEventAds();

    res.status(200).json({
      success: true,
      data: payload || { active: false, events: [] }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const regenerateEventAds = async (req, res) => {
  try {
    const result = await generateEventAds();
    res.status(200).json({ success: true, message: 'Event ads regenerated.', data: result });
  } catch (error) {
    console.error('Regenerate Event Ads Error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};
