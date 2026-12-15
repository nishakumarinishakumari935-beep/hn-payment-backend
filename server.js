require("dotenv").config();

const express = require("express");
const cors = require("cors");
const Razorpay = require("razorpay");
const crypto = require("crypto");

const app = express();

app.use(cors({
    origin: process.env.FRONTEND_URL
        ? process.env.FRONTEND_URL.split(",")
        : true
}));

app.use(express.json());

const PORT = process.env.PORT || 3000;
const MINIMUM_QUANTITY = 10;

// RAZORPAY CONFIGURATION

const razorpay = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET
});

// PHONE.EMAIL LOGIN VERIFICATION

app.post("/phone-email-login", async (req, res) => {
    try {
        const userJsonUrl = req.body.user_json_url;

        if (!userJsonUrl) {
            return res.status(400).json({
                success: false,
                message: "Verification URL is missing."
            });
        }

        // Only accept Phone.Email's official JSON host
        const parsedUrl = new URL(userJsonUrl);

        if (
            parsedUrl.protocol !== "https:" ||
            parsedUrl.hostname !== "user.phone.email" ||
            !/^\/user_[a-zA-Z0-9_-]+\.json$/.test(parsedUrl.pathname)
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid verification URL."
            });
        }

        const controller = new AbortController();

        const timeout = setTimeout(
            () => controller.abort(),
            10000
        );

        let response;

        try {
            response = await fetch(userJsonUrl, {
                method: "GET",
                redirect: "error",
                signal: controller.signal
            });
        } finally {
            clearTimeout(timeout);
        }

        if (!response.ok) {
            return res.status(401).json({
                success: false,
                message: "Phone verification could not be confirmed."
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

        res.json({
            success: true,
            message: "Phone verification successful.",
            mobile: phone
        });

    } catch (error) {
        console.error("Phone.Email Login Error:", error);

        res.status(500).json({
            success: false,
            message: "Phone verification failed."
        });
    }
});
// MOBILE NUMBER FORMAT
