const express = require('express');
const { publicReport } = require('../controllers/reportController');
const { rateLimit } = require('../utils/rateLimit');

const router = express.Router();

// No sign-in here: the link itself is the key. Few tries per address, so a link cannot be guessed.
const limit = rateLimit({ windowMs: 15 * 60 * 1000, max: 40, message: 'Too many tries. Please wait a few minutes and try again.' });

router.get('/:token', limit, publicReport);

module.exports = router;
