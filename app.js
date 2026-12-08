
'use strict';

const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');

const session = require('express-session');
const MySQLStore = require('express-mysql-session')(session);
const path = require('path');
require('dotenv').config();

const db = require('./models/database');
const { createSessionSecurity } = require('./config/sessionSecurity');

const {
    csrfSynchronisedProtection,
    generateToken
} = require('./middlewares/csrfProtection');

const reservationExpiryService = require('./services/reservationExpiryService');
const { startServer } = require('./services/startServer');
const flash = require('connect-flash');

const authRoutes = require('./routes/authroutes');
const loginRoutes = require('./routes/authroutes');
const contactRoutes = require('./routes/contactroutes');
const resetRoutes = require('./routes/resetroutes');
const servicesRoutes = require('./routes/serviceroutes');
const paystackRoutes = require('./routes/paystackroutes');
const dashboardRoutes = require('./routes/dashboardroutes');
const profileRoutes = require('./routes/profileroutes');
const checkoutRoutes = require('./routes/checkoutroutes');
const servingPages = require('./routes/serveroutes');
const adminRoutes = require('./routes/adminroutes');
const vendorRoutes = require('./routes/vendorRoutes');

const app = express();
const PORT = process.env.PORT || 3000;

const sessionSecurity = createSessionSecurity(process.env);

// Use persistent sessions only when explicitly enabled.
const sessionStore = process.env.SESSION_STORE === 'mysql'
    ? new MySQLStore({
        createDatabaseTable: true,
        clearExpired: false,
        expiration: 24 * 60 * 60 * 1000,
        endConnectionOnClose: false
    }, db.promise())
    : undefined;

// Railway forwards one trusted proxy hop and sets X-Forwarded-Proto.
app.set('trust proxy', sessionSecurity.trustProxy);

// Health check.
app.get('/health', (req, res) => {
    res.status(200).json({ status: 'ok' });
});

// View engine.
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Session configuration.
app.use(session({
    ...(sessionStore ? { store: sessionStore } : {}),
    secret: sessionSecurity.secret,
    resave: false,
    saveUninitialized: false,
    cookie: {
        maxAge: 1000 * 60 * 60 * 24,
        httpOnly: true,
        sameSite: 'lax',
        secure: sessionSecurity.secureCookie
    }
}));

// Flash messages require an initialized session.
app.use(flash());

app.use(bodyParser.urlencoded({ extended: true }));

app.use(express.static(path.join(__dirname, 'public')));

app.use(express.urlencoded({ extended: true }));

app.use(cors());

app.use(express.json({
    verify: (req, res, buf) => {
        if (
            req.originalUrl.split('?')[0] ===
            '/checkout/webhook'
        ) {
            req.rawBody = Buffer.from(buf);
        }
    }
}));

// CSRF protection.
//
// Only the two vendor multipart product-upload routes are allowed
// through here. Their CSRF tokens are validated after Multer parses
// the multipart form in vendorRoutes.js.
//
// All other unsafe requests retain global CSRF protection.
app.use((req, res, next) => {
    const pathname = req.originalUrl.split('?')[0];

  const isVendorProductUpload =
    req.method === 'POST' &&
    (
        pathname === '/vendor/products/add' ||
        /^\/vendor\/products\/\d+\/edit$/.test(pathname)
    );

const isPaystackWebhook =
    req.method === 'POST' &&
    pathname === '/checkout/webhook';

if (isVendorProductUpload || isPaystackWebhook) {
    return next();
}
    return csrfSynchronisedProtection(req, res, next);
});

// CSRF token endpoint.
app.get('/csrf-token', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Vary', 'Cookie');

    return res.json({
        csrfToken: generateToken(req)
    });
});

// Application routes.
app.use('/', authRoutes);
app.use('/', loginRoutes);
app.use('/', contactRoutes);
app.use('/', resetRoutes);
app.use('/', servicesRoutes);
app.use('/', paystackRoutes);
app.use('/', dashboardRoutes);
app.use('/', profileRoutes);
app.use('/', servingPages);
app.use('/', checkoutRoutes);
app.use('/', adminRoutes);
app.use('/', vendorRoutes);

console.log(Date.now());

// Default homepage.
app.get('/', (req, res) => {
    res.sendFile(
        path.join(__dirname, 'public', 'homepage.html')
    );
});

// Session check.
app.get('/check-session', (req, res) => {
    if (req.session.user) {
        return res.json({ loggedIn: true });
    }

    return res.json({ loggedIn: false });
});

// Error handling middleware.
app.use((err, req, res, next) => {
    console.error(err.stack);

    // Handle CSRF errors separately.
    if (
        err.code === 'EBADCSRFTOKEN' ||
        err.name === 'ForbiddenError'
    ) {
        res.set('X-CSRF-Error', '1');
        res.set('Cache-Control', 'no-store');

        return res.status(403).send(
            'Your security token is missing or expired. Reload the page and try again.'
        );
    }

    return res.status(500).send('Something went wrong!');
});

// Start application after optional persistent session initialization.
startServer({
    app,
    port: PORT,
    sessionStore,
    reservationExpiryService
}).catch((error) => {
    console.error('Application startup failed:', error);
    process.exitCode = 1;
});
