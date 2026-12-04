const cloudinary = require('cloudinary').v2;
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const multer = require('multer');

const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();
const apiKey = process.env.CLOUDINARY_API_KEY?.trim();
const apiSecret = process.env.CLOUDINARY_API_SECRET?.trim();

if (!cloudName || !apiKey || !apiSecret) {
  console.warn('⚠️  Cloudinary env vars are missing — image uploads will fail.');
} else if (apiKey === 'your_api_key' || cloudName === 'your_cloud_name') {
  console.warn('⚠️  Cloudinary env vars still contain placeholder values from .env — replace them with your real credentials.');
} else {
  console.log(`Cloudinary ready — cloud "${cloudName}", key ending in ...${apiKey.slice(-4)}`);
}

cloudinary.config({
  cloud_name: cloudName,
  api_key: apiKey,
  api_secret: apiSecret,
});

// Only pictures a browser can show: JPG, PNG or WebP (an SVG can carry scripts, so it is refused)
function imageOnly(req, file, cb) {
  if (/^image\/(jpeg|png|webp)$/.test(file.mimetype)) return cb(null, true);
  const err = new Error('Choose a JPG, PNG or WebP picture');
  err.statusCode = 400;
  cb(err);
}

// Photos of products, sales and purchases: at most 10 MB each and 8 per request, pictures only
const photoLimits = { fileSize: 10 * 1024 * 1024, files: 8 };

const storage = new CloudinaryStorage({
  cloudinary,
  params: {
    folder: 'logbase/products',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
    transformation: [{ width: 1200, height: 1200, crop: 'limit' }],
  },
});

const upload = multer({ storage, limits: photoLimits, fileFilter: imageOnly });

// Photos taken while recording a sale (proof of what was sold, condition, etc.)
const saleStorage = new CloudinaryStorage({
  cloudinary,
  params: {
    folder: 'logbase/sales',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
    transformation: [{ width: 1600, height: 1600, crop: 'limit' }],
  },
});

const saleUpload = multer({ storage: saleStorage, limits: photoLimits, fileFilter: imageOnly });

// Photos taken while recording a purchase (the delivery, the goods received, the invoice, etc.)
const purchaseStorage = new CloudinaryStorage({
  cloudinary,
  params: {
    folder: 'logbase/purchases',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
    transformation: [{ width: 1600, height: 1600, crop: 'limit' }],
  },
});

const purchaseUpload = multer({ storage: purchaseStorage, limits: photoLimits, fileFilter: imageOnly });

// Photos kept on a tailor order (the style the customer wants)
const jobStorage = new CloudinaryStorage({
  cloudinary,
  params: {
    folder: 'logbase/jobs',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
    transformation: [{ width: 1600, height: 1600, crop: 'limit' }],
  },
});

const jobUpload = multer({ storage: jobStorage, limits: photoLimits, fileFilter: imageOnly });

// A person's own profile photo: one picture, cropped to a square around the face, at most 5 MB
const avatarStorage = new CloudinaryStorage({
  cloudinary,
  params: {
    folder: 'logbase/profiles',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
    transformation: [{ width: 400, height: 400, crop: 'fill', gravity: 'face' }],
  },
});

const avatarUpload = multer({
  storage: avatarStorage,
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: imageOnly,
});

// The wide picture behind the top of a person's profile page: one picture, cropped to a banner, at most 5 MB
const coverStorage = new CloudinaryStorage({
  cloudinary,
  params: {
    folder: 'logbase/covers',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
    transformation: [{ width: 1600, height: 480, crop: 'fill', gravity: 'auto' }],
  },
});

const coverUpload = multer({
  storage: coverStorage,
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: imageOnly,
});

// The business logo (Settings > Organization): one picture, kept whole (not cropped), at most 3 MB. A PNG keeps its see-through background.
const logoStorage = new CloudinaryStorage({
  cloudinary,
  params: {
    folder: 'logbase/logos',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
    transformation: [{ width: 600, height: 600, crop: 'limit' }],
  },
});

const logoUpload = multer({
  storage: logoStorage,
  limits: { fileSize: 3 * 1024 * 1024, files: 1 },
  fileFilter: imageOnly,
});

// Policy and claim papers: pictures or PDFs, kept as they are (no resizing), at most 10 MB each
function imageOrPdf(req, file, cb) {
  if (/^image\/(jpeg|png|webp)$/.test(file.mimetype) || file.mimetype === 'application/pdf') return cb(null, true);
  const err = new Error('Choose a JPG, PNG, WebP or PDF file');
  err.statusCode = 400;
  cb(err);
}

const paperStorage = new CloudinaryStorage({
  cloudinary,
  params: {
    folder: 'logbase/policy-papers',
    resource_type: 'auto',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp', 'pdf'],
  },
});

const paperUpload = multer({ storage: paperStorage, limits: { fileSize: 10 * 1024 * 1024, files: 5 }, fileFilter: imageOrPdf });

module.exports = { cloudinary, upload, saleUpload, purchaseUpload, jobUpload, avatarUpload, coverUpload, logoUpload, paperUpload };
