require("dotenv").config();

const express = require("express");
const cors = require("cors");
const Razorpay = require("razorpay");
const crypto = require("crypto");

const app = express();

app.use(express.json({ limit: "20kb" }));

const PORT = process.env.PORT || 3000;
const MINIMUM_QUANTITY = 10;

// ======================================
// CORS SETTINGS
// ======================================

const allowedOrigins = new Set([
"https://hngrocery.com",
"https://www.hngrocery.com",

...(process.env.FRONTEND_URL || "")
    .split(",")
    .filter(Boolean)
    .map(value => {
        try {
            return new URL(value.trim()).origin;
        } catch {
            return "";
        }
    })

]);

app.use(cors({

origin: function(origin, callback) {

    if (!origin || allowedOrigins.has(origin)) {
        return callback(null, true);
    }

    console.log("CORS blocked origin:", origin);

    return callback(null, false);
},

methods: ["GET", "POST", "OPTIONS"],

allowedHeaders: ["Content-Type"],

optionsSuccessStatus: 204

}));

// ======================================
// REQUEST LOGS
// ======================================

app.use((req, res, next) => {

console.log("REQUEST:", req.method, req.url);
console.log("ORIGIN:", req.headers.origin);

next();

});

// ======================================
// RAZORPAY SETTINGS
// ======================================

let razorpay = null;

if (
process.env.RAZORPAY_KEY_ID &&
process.env.RAZORPAY_KEY_SECRET
) {

razorpay = new Razorpay({

    key_id: process.env.RAZORPAY_KEY_ID,

    key_secret: process.env.RAZORPAY_KEY_SECRET

});

} else {

console.log("WARNING: Razorpay keys not configured.");

}

// ======================================
// HOME ROUTE
// ======================================

app.get("/", (req, res) => {

res.json({

    success: true,

    message: "HN ENTERPRISES Payment Backend is Running!"

});

});

// ======================================
// RESEND EMAIL NOTIFICATION
// ======================================

app.post("/send-order-email", async (req, res) => {

let timeout;

try {

    const API_KEY = process.env.RESEND_API_KEY;
    const TO_EMAIL = process.env.ORDER_NOTIFY_EMAIL;
    const FROM_EMAIL = process.env.RESEND_FROM_EMAIL;

    if (!API_KEY || !TO_EMAIL || !FROM_EMAIL) {

        console.error("Resend environment variables missing.");

        return res.status(503).json({

            success: false,

            message: "Email service is not configured."

        });

    }

    const order = req.body || {};

    const {
        customerName,
        mobile,
        productName,
        quantity,
        price,
        totalAmount,
        address,
        paymentMethod,
        paymentStatus,
        orderDate,
        deliveryDate
    } = order;

    if (
        typeof customerName !== "string" ||
        !customerName.trim() ||
        customerName.length > 100 ||

        !/^[6-9]\d{9}$/.test(String(mobile || "")) ||

        typeof productName !== "string" ||
        !productName.trim() ||
        productName.length > 100 ||

        !Number.isSafeInteger(Number(quantity)) ||
        Number(quantity) < MINIMUM_QUANTITY ||

        !Number.isFinite(Number(totalAmount)) ||
        Number(totalAmount) <= 0 ||

        typeof address !== "string" ||
        !address.trim() ||
        address.length > 1000

    ) {

        return res.status(400).json({

            success: false,

            message: "Invalid order details."

        });

    }

    const emailText = `

HN ENTERPRISES
NEW CUSTOMER ORDER

---

Customer Name: ${customerName}

Mobile Number: ${mobile}

Product: ${productName}

Quantity: ${quantity} packets

Price Per Packet: Rs. ${price || "Not available"}

Total Amount: Rs. ${totalAmount}

Delivery Address:
${address}

Payment Method: ${paymentMethod || "Not available"}

Payment Status: ${paymentStatus || "Pending"}

Order Date: ${orderDate || "Not available"}

Expected Delivery: ${deliveryDate || "Not available"}

---

Thank you for choosing HN GROCERY.

HN ENTERPRISES
Quality Products • Trusted Service
`;

    const controller = new AbortController();

    timeout = setTimeout(() => {
        controller.abort();
    }, 15000);

    const response = await fetch(
        "https://api.resend.com/emails",
        {

            method: "POST",

            headers: {

                "Authorization": `Bearer ${API_KEY}`,

                "Content-Type": "application/json"

            },

            body: JSON.stringify({

                from: FROM_EMAIL,

                to: [TO_EMAIL],

                subject: "New Order Confirmed - HN ENTERPRISES",

                text: emailText

            }),

            signal: controller.signal

        }
    );

    const result = await response.json();

    if (!response.ok) {

        console.error("Resend API Error:", result);

        return res.status(502).json({

            success: false,

            message: "Email could not be sent."

        });

    }

    console.log("Order Email Sent:", result.id);

    return res.json({

        success: true,

        message: "Order email sent successfully.",

        emailId: result.id

    });

} catch (error) {

    console.error("Order Email Error:", error.message);

    return res.status(500).json({

        success: false,

        message: "Unable to send order email."

    });

} finally {

    if (timeout) {
        clearTimeout(timeout);
    }

}

});

// ======================================
// PHONE.EMAIL LOGIN VERIFICATION
// ======================================

app.post("/phone-email-login", async (req, res) => {

let timeout;

try {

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

    timeout = setTimeout(() => {
        controller.abort();
    }, 10000);

    const response = await fetch(parsedUrl.href, {

        method: "GET",

        redirect: "error",

        signal: controller.signal,

        headers: {
            Accept: "application/json"
        }

    });

    if (!response.ok) {

        return res.status(401).json({

            success: false,

            message: "Phone verification could not be confirmed."

        });

    }

    const contentType =
        response.headers.get("content-type") || "";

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

    if (
        countryCode !== "91" ||
        !/^[6-9]\d{9}$/.test(phone)
    ) {

        return res.status(400).json({

            success: false,

            message: "Invalid Indian mobile number."

        });

    }

    return res.json({

        success: true,

        verified: true,

        message: "Phone verification successful.",

        mobile: phone

    });

} catch (error) {

    console.error("Phone.Email Login Error:", error.message);

    return res.status(500).json({

        success: false,

        message: "Phone verification failed."

    });

} finally {

    if (timeout) {
        clearTimeout(timeout);
    }

}

});

// ======================================
// CREATE RAZORPAY ORDER
// ======================================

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
        quantity < MINIMUM_QUANTITY
    ) {

        return res.status(400).json({

            success: false,

            message: "Minimum order quantity is 10 packets."

        });

    }

    if (
        !Number.isSafeInteger(amount) ||
        amount < 100
    ) {

        return res.status(400).json({

            success: false,

            message: "Invalid payment amount."

        });

    }

    const order = await razorpay.orders.create({

        amount: amount,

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

// ======================================
// VERIFY RAZORPAY PAYMENT
// ======================================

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
        !razorpay_order_id ||
        !razorpay_payment_id ||
        !/^[a-f0-9]{64}$/i.test(razorpay_signature || "")
    ) {

        return res.status(400).json({

            success: false,

            message: "Payment details are missing or invalid."

        });

    }

    const body =
        razorpay_order_id + "|" + razorpay_payment_id;

    const expectedSignature = crypto

        .createHmac(
            "sha256",
            process.env.RAZORPAY_KEY_SECRET
        )

        .update(body)

        .digest("hex");

    const isValid = crypto.timingSafeEqual(

        Buffer.from(expectedSignature, "hex"),

        Buffer.from(razorpay_signature, "hex")

    );

    if (!isValid) {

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

// ======================================
// SERVER START
// ======================================

app.listen(PORT, () => {

console.log(
    `HN Payment Backend running on port ${PORT}`
);

});
