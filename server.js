require("dotenv").config();

const express = require("express");
const cors = require("cors");
const Razorpay = require("razorpay");
const crypto = require("crypto");
const { Pool } = require("pg");

const app = express();
app.use(express.json({ limit: "20kb" }));

const PORT = process.env.PORT || 3000;
const MINIMUM_QUANTITY = 10;

const PRODUCTS = {
    "Garam Masala": 80,
    "Red Mirch": 50,
    "Dhaniya": 60,
    "Mustard": 40,
    "Tejpatta": 30,
    "Zeera": 60
};

// DATABASE
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL
        ? { rejectUnauthorized: false }
        : false
});

// CORS
const allowedOrigins = new Set([
    "https://hngrocery.com",
    "https://www.hngrocery.com",
    ...(process.env.FRONTEND_URL || "")
        .split(",")
        .map(value => {
            try {
                return new URL(value.trim()).origin;
            } catch {
                return "";
            }
        })
        .filter(Boolean)
]);

app.use(cors({
    origin(origin, callback) {
        if (!origin || allowedOrigins.has(origin)) {
            return callback(null, true);
        }
        return callback(new Error("CORS blocked"));
    },
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    optionsSuccessStatus: 204
}));

app.use((req, res, next) => {
    console.log("REQUEST:", req.method, req.url);
    next();
});

// RAZORPAY
let razorpay = null;

if (
    process.env.RAZORPAY_KEY_ID &&
    process.env.RAZORPAY_KEY_SECRET
) {
    razorpay = new Razorpay({
        key_id: process.env.RAZORPAY_KEY_ID,
        key_secret: process.env.RAZORPAY_KEY_SECRET
    });
}

// EMAIL SETTINGS
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const RESEND_FROM_EMAIL = process.env.RESEND_FROM_EMAIL;
const ORDER_NOTIFY_EMAIL = process.env.ORDER_NOTIFY_EMAIL;

async function sendResendEmail(order) {
    if (!RESEND_API_KEY || !RESEND_FROM_EMAIL || !ORDER_NOTIFY_EMAIL) {
        throw new Error("Email settings are incomplete.");
    }

    const emailText = `
HN ENTERPRISES
NEW CUSTOMER ORDER

Order ID: ${order.orderId || "Not Available"}
Customer: ${order.customerName}
Mobile: ${order.mobile}

Product: ${order.productName}
Quantity: ${order.quantity} Packets
Price: Rs. ${order.price}
Total: Rs. ${order.totalAmount}

Address:
${order.address}

Payment Method: ${order.paymentMethod || "Not Available"}
Payment Status: ${order.paymentStatus || "Pending"}

Order Date: ${order.orderDate || "Not Available"}
Expected Delivery: ${order.deliveryDate || "Not Available"}

HN ENTERPRISES
Quality Products • Trusted Service
Nirala Nagar, Siwan, Bihar
`;

    const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${RESEND_API_KEY}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({
            from: RESEND_FROM_EMAIL,
            to: [ORDER_NOTIFY_EMAIL],
            subject: `New Order - ${order.productName} - HN ENTERPRISES`,
            text: emailText
        }),
        signal: AbortSignal.timeout(20000)
    });

    const result = await response.json();

    if (!response.ok) {
        throw new Error(result.message || "Email sending failed.");
    }

    return result;
}

// SESSION TOKEN
function createSessionToken(mobile) {
    const payload = Buffer.from(JSON.stringify({
        mobile,
        expires: Date.now() + 30 * 24 * 60 * 60 * 1000
    })).toString("base64url");

    const signature = crypto
        .createHmac("sha256", process.env.SESSION_SECRET)
        .update(payload)
        .digest("hex");

    return payload + "." + signature;
}

function verifySessionToken(token) {
    try {
        if (!process.env.SESSION_SECRET) return null;

        const parts = String(token || "").split(".");
        if (parts.length !== 2) return null;

        const [payload, signature] = parts;

        const expected = crypto
            .createHmac("sha256", process.env.SESSION_SECRET)
            .update(payload)
            .digest("hex");

        const actualBuffer = Buffer.from(signature, "hex");
        const expectedBuffer = Buffer.from(expected, "hex");

        if (
            actualBuffer.length !== expectedBuffer.length ||
            !crypto.timingSafeEqual(actualBuffer, expectedBuffer)
        ) {
            return null;
        }

        const data = JSON.parse(
            Buffer.from(payload, "base64url").toString("utf8")
        );

        if (
            !/^[6-9]\d{9}$/.test(data.mobile || "") ||
            !Number.isFinite(data.expires) ||
            data.expires < Date.now()
        ) {
            return null;
        }

        return data.mobile;

    } catch {
        return null;
    }
}

function requireCustomer(req, res, next) {
    const authorization = req.headers.authorization || "";
    const token = authorization.startsWith("Bearer ")
        ? authorization.slice(7)
        : "";

    const mobile = verifySessionToken(token);

    if (!mobile) {
        return res.status(401).json({
            success: false,
            message: "Login session expired. Please login again."
        });
    }

    req.customerMobile = mobile;
    next();
}

// DATABASE TABLE
async function initializeDatabase() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS hn_orders (
            id BIGSERIAL PRIMARY KEY,
            order_id VARCHAR(100) UNIQUE NOT NULL,
            mobile VARCHAR(10) NOT NULL,
            customer_name VARCHAR(100) NOT NULL,
            product_name VARCHAR(100) NOT NULL,
            quantity INTEGER NOT NULL,
            price NUMERIC(10,2) NOT NULL,
            total_amount NUMERIC(12,2) NOT NULL,
            address TEXT NOT NULL,
            payment_method VARCHAR(100),
            payment_status VARCHAR(100),
            order_status VARCHAR(100),
            order_date TEXT,
            delivery_date TEXT,
            razorpay_order_id TEXT,
            razorpay_payment_id TEXT,
            email_notification_status VARCHAR(30),
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);

    console.log("HN Orders database ready.");
}

// HOME
app.get("/", (req, res) => {
    res.json({
        success: true,
        message: "HN ENTERPRISES Payment Backend is Running!",
        databaseConfigured: Boolean(process.env.DATABASE_URL),
        emailConfigured: Boolean(
            RESEND_API_KEY && RESEND_FROM_EMAIL && ORDER_NOTIFY_EMAIL
        ),
        paymentConfigured: Boolean(razorpay)
    });
});

// PHONE.EMAIL LOGIN
app.post("/phone-email-login", async (req, res) => {
    let timeout;

    try {
        if (!process.env.SESSION_SECRET) {
            return res.status(503).json({
                success: false,
                message: "Login security is not configured."
            });
        }

        const userJsonUrl = req.body?.user_json_url;

        if (
            typeof userJsonUrl !== "string" ||
            userJsonUrl.length > 2048
        ) {
            return res.status(400).json({
                success: false,
                message: "Verification URL is missing or invalid."
            });
        }

        const parsedUrl = new URL(userJsonUrl);

        if (
            parsedUrl.protocol !== "https:" ||
            parsedUrl.hostname !== "user.phone.email" ||
            parsedUrl.port ||
            parsedUrl.username ||
            parsedUrl.password ||
            !/^\/user_[a-zA-Z0-9_-]+\.json$/.test(parsedUrl.pathname) ||
            parsedUrl.search ||
            parsedUrl.hash
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid verification URL."
            });
        }

        const controller = new AbortController();

        timeout = setTimeout(() => controller.abort(), 10000);

        const response = await fetch(parsedUrl.href, {
            method: "GET",
            redirect: "error",
            signal: controller.signal,
            headers: { Accept: "application/json" }
        });

        if (!response.ok) {
            return res.status(401).json({
                success: false,
                message: "Phone verification could not be confirmed."
            });
        }

        const contentType = response.headers.get("content-type") || "";

        if (!contentType.includes("application/json")) {
            return res.status(401).json({
                success: false,
                message: "Invalid verification response."
            });
        }

        const userData = await response.json();

        const countryCode = String(
            userData.user_country_code || ""
        ).replace(/\D/g, "");

        const phone = String(
            userData.user_phone_number || ""
        ).replace(/\D/g, "");

        if (countryCode !== "91" || !/^[6-9]\d{9}$/.test(phone)) {
            return res.status(400).json({
                success: false,
                message: "Invalid Indian mobile number."
            });
        }

        return res.json({
            success: true,
            verified: true,
            mobile: phone,
            sessionToken: createSessionToken(phone),
            message: "Phone verification successful."
        });

    } catch (error) {
        console.error("Phone.Email Login Error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Phone verification failed."
        });

    } finally {
        if (timeout) clearTimeout(timeout);
    }
});

// SAVE CUSTOMER ORDER
app.post("/save-order", requireCustomer, async (req, res) => {
    try {
        const order = req.body || {};

        const {
            orderId,
            customerName,
            mobile,
            productName,
            quantity,
            price,
            totalAmount,
            address,
            paymentMethod,
            paymentStatus,
            orderStatus,
            orderDate,
            deliveryDate,
            razorpayOrderId,
            razorpayPaymentId,
            emailNotificationStatus
        } = order;

        if (mobile !== req.customerMobile) {
            return res.status(403).json({
                success: false,
                message: "Customer mobile does not match login."
            });
        }

        if (
            typeof orderId !== "string" ||
            !/^[A-Za-z0-9_-]{5,100}$/.test(orderId) ||
            typeof customerName !== "string" ||
            !customerName.trim() ||
            customerName.length > 100 ||
            typeof address !== "string" ||
            !address.trim() ||
            address.length > 1000 ||
            !Object.prototype.hasOwnProperty.call(PRODUCTS, productName)
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid order details."
            });
        }

        const q = Number(quantity);
        const p = Number(price);
        const total = Number(totalAmount);

        if (
            !Number.isSafeInteger(q) ||
            q < MINIMUM_QUANTITY ||
            p !== PRODUCTS[productName] ||
            total !== q * p
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid order quantity or amount."
            });
        }

        await pool.query(`
            INSERT INTO hn_orders (
                order_id, mobile, customer_name, product_name,
                quantity, price, total_amount, address,
                payment_method, payment_status, order_status,
                order_date, delivery_date, razorpay_order_id,
                razorpay_payment_id, email_notification_status
            )
            VALUES (
                $1,$2,$3,$4,$5,$6,$7,$8,
                $9,$10,$11,$12,$13,$14,$15,$16
            )
            ON CONFLICT (order_id) DO NOTHING
        `, [
            orderId,
            req.customerMobile,
            customerName.trim(),
            productName,
            q,
            p,
            total,
            address.trim(),
            paymentMethod || "",
            paymentStatus || "",
            orderStatus || "",
            orderDate || "",
            deliveryDate || "",
            razorpayOrderId || "",
            razorpayPaymentId || "",
            emailNotificationStatus || "Pending"
        ]);

        return res.json({
            success: true,
            message: "Order saved successfully.",
            orderId
        });

    } catch (error) {
        console.error("SAVE ORDER ERROR:", error);

        return res.status(500).json({
            success: false,
            message: "Order could not be saved."
        });
    }
});

// GET CUSTOMER ORDERS
app.get("/my-orders", requireCustomer, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT
                order_id AS "orderId",
                customer_name AS "customerName",
                mobile,
                product_name AS "productName",
                quantity,
                price,
                total_amount AS "totalAmount",
                address,
                payment_method AS "paymentMethod",
                payment_status AS "paymentStatus",
                order_status AS "orderStatus",
                order_date AS "orderDate",
                delivery_date AS "deliveryDate",
                email_notification_status AS "emailNotificationStatus",
                created_at AS "createdAt"
            FROM hn_orders
            WHERE mobile = $1
            ORDER BY created_at DESC
        `, [req.customerMobile]);

        return res.json({
            success: true,
            orders: result.rows
        });

    } catch (error) {
        console.error("MY ORDERS ERROR:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to load orders."
        });
    }
});

// SEND ORDER EMAIL
app.post("/send-order-email", async (req, res) => {
    try {
        const order = req.body || {};

        const {
            customerName,
            mobile,
            productName,
            quantity,
            price,
            totalAmount,
            address
        } = order;

        if (
            typeof customerName !== "string" ||
            !customerName.trim() ||
            customerName.length > 100 ||
            !/^[6-9]\d{9}$/.test(String(mobile || "")) ||
            typeof address !== "string" ||
            !address.trim() ||
            address.length > 1000 ||
            !Object.prototype.hasOwnProperty.call(PRODUCTS, productName)
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid customer or product details."
            });
        }

        const q = Number(quantity);
        const p = Number(price);
        const total = Number(totalAmount);

        if (
            !Number.isSafeInteger(q) ||
            q < MINIMUM_QUANTITY ||
            p !== PRODUCTS[productName] ||
            total !== q * p
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid order amount or quantity."
            });
        }

        const result = await sendResendEmail({
            ...order,
            quantity: q,
            price: p,
            totalAmount: total
        });

        return res.json({
            success: true,
            message: "Order notification sent successfully.",
            emailId: result.id
        });

    } catch (error) {
        console.error("ORDER EMAIL ERROR:", error.message);

        return res.status(500).json({
            success: false,
            message: "Order notification could not be sent."
        });
    }
});

// CREATE RAZORPAY ORDER
app.post("/create-order", async (req, res) => {
    try {
        if (!razorpay) {
            return res.status(503).json({
                success: false,
                message: "Payment service is not configured."
            });
        }

        const quantity = Number(req.body.quantity);
        const amount = Number(req.body.amount);

        if (
            !Number.isSafeInteger(quantity) ||
            quantity < MINIMUM_QUANTITY ||
            !Number.isSafeInteger(amount) ||
            amount < 100
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid payment amount or quantity."
            });
        }

        const order = await razorpay.orders.create({
            amount,
            currency: "INR",
            receipt: "HN_" + Date.now(),
            notes: {
                quantity: String(quantity),
                company: "HN ENTERPRISES"
            }
        });

        return res.json({
            success: true,
            orderId: order.id,
            amount: order.amount,
            currency: order.currency,
            keyId: process.env.RAZORPAY_KEY_ID
        });

    } catch (error) {
        console.error("Create order error:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to create payment order."
        });
    }
});

// VERIFY RAZORPAY PAYMENT
app.post("/verify-payment", (req, res) => {
    try {
        if (!process.env.RAZORPAY_KEY_SECRET) {
            return res.status(503).json({
                success: false,
                message: "Payment verification is not configured."
            });
        }

        const {
            razorpay_order_id,
            razorpay_payment_id,
            razorpay_signature
        } = req.body || {};

        if (
            typeof razorpay_order_id !== "string" ||
            typeof razorpay_payment_id !== "string" ||
            !/^[a-f0-9]{64}$/i.test(razorpay_signature || "")
        ) {
            return res.status(400).json({
                success: false,
                message: "Payment details are invalid."
            });
        }

        const expected = crypto
            .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
            .update(razorpay_order_id + "|" + razorpay_payment_id)
            .digest("hex");

        const valid = crypto.timingSafeEqual(
            Buffer.from(expected, "hex"),
            Buffer.from(razorpay_signature, "hex")
        );

        if (!valid) {
            return res.status(400).json({
                success: false,
                message: "Payment verification failed."
            });
        }

        return res.json({
            success: true,
            message: "Payment verified successfully.",
            paymentId: razorpay_payment_id
        });

    } catch (error) {
        console.error("Verification error:", error);

        return res.status(500).json({
            success: false,
            message: "Payment verification error."
        });
    }
});

// START SERVER AFTER DATABASE IS READY
initializeDatabase()
    .then(() => {
        app.listen(PORT, () => {
            console.log(`HN Payment Backend running on port ${PORT}`);
        });
    })
    .catch(error => {
        console.error("Database initialization failed:", error);
        process.exit(1);
    });
