import { NextResponse } from "next/server";
import jwt from "jsonwebtoken";
import { connectDB } from "@/lib/mongodb";
import Order from "@/models/Order";
import User from "@/models/User";
import PricingConfig from "@/models/PricingConfig";

import crypto from "crypto";

/* =====================================================
   TYPES
===================================================== */

type MembershipConfig = {
  items: Record<string, number>;
};

type OTTConfig = Record<string, number>;

/* =====================================================
   STATIC PRICING (SERVER TRUSTED)
===================================================== */

const MEMBERSHIPS: Record<string, MembershipConfig> = {
  "silver-membership": {
    items: {
      "silver-1m": 99,
      "silver-3m": 299,
    },
  },
  "reseller-membership": {
    items: {
      "reseller-1m": 99,
      "reseller-3m": 299,
    },
  },
};

const OTTS: Record<string, OTTConfig> = {
  "youtube-premium": {
    "yt-1m": 30,
    "yt-3m": 90,
  },
  netflix: {
    "nf-1m": 99,
    "nf-3m": 249,
  },
  spotify: {
    "sp-1m": 119,
    "sp-3m": 299,
  },
};

/* =====================================================
   PRICE RESOLVER
===================================================== */

async function resolvePrice(
  gameSlug: string,
  itemSlug: string,
  userType: string
): Promise<number> {
  // MEMBERSHIPS
  if (MEMBERSHIPS[gameSlug]) {
    const price = MEMBERSHIPS[gameSlug].items[itemSlug];
    if (!price) throw new Error("Invalid membership item");
    return price;
  }

  // OTTS
  if (OTTS[gameSlug]) {
    const price = OTTS[gameSlug][itemSlug];
    if (!price) throw new Error("Invalid OTT item");
    return price;
  }

  // GAMES
  const resp = await fetch(
    `https://game-off-ten.vercel.app/api/v1/game/${gameSlug}`,
    {
      headers: {
        "x-api-key": process.env.API_SECRET_KEY!,
      },
      next: { revalidate: 60 } // Cache for 1 min to reduce server load
    }
  );

  const data = await resp.json();
  if (!data?.data?.itemId) throw new Error("Game not found");

  const baseItem = data.data.itemId.find(
    (i: any) => i.itemSlug === itemSlug
  );

  if (!baseItem) throw new Error("Invalid game item");

  let price = Number(baseItem.sellingPrice);

  if (userType !== "owner") {
    await connectDB();
    const pricingConfig = await PricingConfig.findOne({ userType }).lean();

    if (pricingConfig) {
      const override = pricingConfig.overrides?.find(
        (o: any) =>
          o.gameSlug === gameSlug && o.itemSlug === itemSlug
      );

      if (override) {
        if (override.isOutOfStock) {
          throw new Error("Item is currently out of stock");
        }

        if (override.isOverride) {
          price = Number(override.fixedPrice);
        } else if (pricingConfig.slabs?.length) {
          const slab = pricingConfig.slabs.find(
            (s: any) => price >= s.min && price < s.max
          );
          if (slab) price = price * (1 + slab.percent / 100);
        }
      } else if (pricingConfig.slabs?.length) {
        const slab = pricingConfig.slabs.find(
          (s: any) => price >= s.min && price < s.max
        );
        if (slab) price = price * (1 + slab.percent / 100);
      }
    }
  }

  return Math.ceil(price);
}

/* =====================================================
   CREATE ORDER API
===================================================== */

export async function POST(req: Request) {
  try {
    await connectDB();

    /* ---------- AUTH (JWT) ---------- */
    const authHeader = req.headers.get("authorization");

    if (!authHeader?.startsWith("Bearer ")) {
      return NextResponse.json(
        { success: false, message: "Unauthorized" },
        { status: 401 }
      );
    }

    let decoded: any;
    try {
      decoded = jwt.verify(
        authHeader.split(" ")[1],
        process.env.JWT_SECRET!
      );
    } catch {
      return NextResponse.json(
        { success: false, message: "Invalid token" },
        { status: 401 }
      );
    }

    const userId = decoded.userId || null;
    const userType = decoded.userType || "user";

    /* ---------- BODY ---------- */
    const body = await req.json();

    const {
      gameSlug,
      itemSlug,
      itemName,
      playerId,
      zoneId,
      paymentMethod,
      email,
      phone,
      currency = "INR",
    } = body;

    if (
      !gameSlug ||
      !itemSlug ||
      !playerId ||
      !zoneId ||
      !paymentMethod
    ) {
      return NextResponse.json({
        success: false,
        message: "Missing required fields",
      });
    }

    if (!email) {
      return NextResponse.json({
        success: false,
        message: "Provide email or phone",
      });
    }

    /* ---------- SERVER PRICE ---------- */
    const price = await resolvePrice(gameSlug, itemSlug, userType);

    /* ---------- WALLET PAYMENT CHECK ---------- */
    let user = null;
    if (paymentMethod === "wallet") {
      if (!userId) {
        return NextResponse.json({
          success: false,
          message: "You must be logged in to use wallet",
        });
      }

      // Check Role Authorization
      const allowedRoles = ["owner", "admin", "member", "user"];
      if (!allowedRoles.includes(userType)) {
        return NextResponse.json({
          success: false,
          message: "Wallet payments are available for all logged-in users",
        });
      }

      // Check Transaction Limit (₹1000)
      if (price > 1000) {
        return NextResponse.json({
          success: false,
          message: "Wallet payments are limited to ₹1000 and below per transaction",
        });
      }

      user = await User.findById(userId);
      if (!user) {
        return NextResponse.json({
          success: false,
          message: "User not found",
        });
      }

      if ((user.wallet || 0) < price) {
        return NextResponse.json({
          success: false,
          message: "Insufficient wallet balance",
        });
      }
    }

    /* ---------- ORDER ID ---------- */
    const orderId = (
      "YUJITK" +
      Date.now().toString(36) +
      crypto.randomBytes(8).toString("hex")
    ).toUpperCase();

    const expiresAt = new Date(Date.now() + 30 * 60 * 1000);

    /* ---------- CREATE ORDER ---------- */
    const newOrder = await Order.create({
      orderId,
      userId,
      gameSlug,
      itemSlug,
      itemName,
      playerId,
      zoneId,
      paymentMethod,
      price,
      email: email || null,
      phone: phone || null,
      currency,
      status: "pending",
      paymentStatus: paymentMethod === "wallet" ? "success" : "pending",
      topupStatus: "pending",
      expiresAt,
    });

    /* ---------- RESOLVE PAYMENT FLOW ---------- */
    if (paymentMethod === "wallet") {
      // 1. ATOMIC BALANCE DEDUCTION (Prevents race conditions)
      const updatedUser = await User.findOneAndUpdate(
        { _id: userId, wallet: { $gte: price } },
        { $inc: { wallet: -price } },
        { new: true }
      );

      if (!updatedUser) {
        // Rollback order if balance check fails at the last second
        await Order.deleteOne({ orderId });
        return NextResponse.json({
          success: false,
          message: "Insufficient wallet balance or concurrent request error",
        });
      }

      // 2. Record Wallet Transaction
      const WalletTransaction = (await import("@/models/WalletTransaction")).default;
      const transactionId = "TXN" + crypto.randomBytes(6).toString("hex").toUpperCase();

      await WalletTransaction.create({
        transactionId,
        userId,
        amount: price,
        type: "spend",
        status: "success",
        description: `Purchase: ${itemName}`,
        metadata: {
          gameOrderId: orderId,
          paymentMethod: "wallet",
        },
      });

      return NextResponse.json({
        success: true,
        orderId,
        paymentUrl: `${process.env.NEXT_PUBLIC_BASE_URLU || ""}/payment/topup-complete?orderId=${orderId}`,
      });
    }

    /* ---------- PAYMENT GATEWAY (For UPI/QR etc) ---------- */
    const formData = new URLSearchParams();
    if (phone) formData.append("customer_mobile", phone);
    formData.append("user_token", process.env.XTRA_USER_TOKEN!);
    formData.append("amount", String(price));
    formData.append("order_id", orderId);
    formData.append(
      "redirect_url",
      `${process.env.NEXT_PUBLIC_BASE_URLU}/payment/topup-complete`
    );

    const resp = await fetch("https://pay.mlbbtopup.in/api/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formData.toString(),
    });

    const data = await resp.json();

    if (!data?.status) {
      return NextResponse.json({
        success: false,
        message: "Payment gateway error",
      });
    }

    newOrder.gatewayOrderId = data.result.orderId;
    await newOrder.save();

    return NextResponse.json({
      success: true,
      orderId,
      paymentUrl: data.result.payment_url,
    });

  } catch (err: any) {
    console.error("CREATE ORDER ERROR:", err);
    return NextResponse.json(
      { success: false, message: err.message },
      { status: 500 }
    );
  }
}
