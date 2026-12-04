'use strict';

const multer = require('multer');
const { isRequestValid } = require('./csrfProtection');

const upload = multer({
    storage: multer.memoryStorage(),

    limits: {
        fileSize: 5 * 1024 * 1024,
        files: 1
    },

    fileFilter: (req, file, callback) => {
        const allowedTypes = [
            'image/jpeg',
            'image/png',
            'image/webp'
        ];

        if (!allowedTypes.includes(file.mimetype)) {
            return callback(
                new Error('Only JPG, PNG and WebP images are allowed.')
            );
        }

        callback(null, true);
    }
});

function verifyUploadCsrf(req, res, next) {
    if (!isRequestValid(req)) {
        return res.status(403).send(
            'Your security token is invalid or expired. Please refresh the page and try again.'
        );
    }

    next();
}

module.exports = {
    upload,
    verifyUploadCsrf
};
