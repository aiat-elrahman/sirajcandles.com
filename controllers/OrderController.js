import Order from "../models/Order.js";
import Product from "../models/Product.js";
import Discount from "../models/Discount.js";
import nodemailer from "nodemailer";
import { notifyNewOrder } from "../services/notifier.js";
import SiteSettings from "../models/SiteSettings.js";
import { sendMetaPurchase } from "../services/metaConversions.js";

// ── Notification helpers ──────────────────────────────────────────────────────

// Build a readable order summary used in both Telegram and Email
const buildOrderSummary = (order) => {
  const { customerInfo, items, totalAmount, shippingFee, discountAmount, discountCode, paymentMethod } = order;

  const itemLines = items.map(i =>
    `  • ${i.name}${i.variantName ? ` (${i.variantName})` : ''} × ${i.quantity} — ${(i.price * i.quantity).toFixed(2)} EGP`
  ).join('\n');

  return {
    customerName:  customerInfo?.name  || 'Unknown',
    customerPhone: customerInfo?.phone || '—',
    customerCity:  customerInfo?.city  || '—',
    itemLines,
    total:         totalAmount?.toFixed(2)    || '0.00',
    shipping:      shippingFee?.toFixed(2)    || '0.00',
    discount:      discountAmount?.toFixed(2) || '0.00',
    discountCode:  discountCode || null,
    payment:       paymentMethod || 'Online',
    orderId:       order._id?.toString().slice(-8).toUpperCase(),
  };
};

// Send Telegram notification to the orders group
const sendTelegramNotification = async (order) => {
  const token  = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return; // silently skip if not configured

  try {
    const s = buildOrderSummary(order);
    const text =
      `🛍️ *New Order — Siraj Candles*\n\n` +
      `👤 ${s.customerName}\n` +
      `📍 ${s.customerCity}\n` +
      `📞 ${s.customerPhone}\n\n` +
      `*Items:*\n${s.itemLines}\n\n` +
      (s.discountCode ? `🏷️ Discount: ${s.discountCode} (-${s.discount} EGP)\n` : '') +
      `🚚 Shipping: ${s.shipping} EGP\n` +
      `💰 *Total: ${s.total} EGP*\n` +
      `💳 Payment: ${s.payment}\n\n` +
      `🔖 Order ID: #${s.orderId}`;

    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'Markdown' }),
    });
  } catch (err) {
    console.error('Telegram notification failed:', err.message);
    // Never block the order response — just log and continue
  }
};

// Send email notification to admin
const sendEmailNotification = async (order) => {
  const gmailUser = process.env.GMAIL_USER;
  const gmailPass = process.env.GMAIL_APP_PASSWORD;
  const adminEmail = process.env.ADMIN_EMAIL;
  if (!gmailUser || !gmailPass || !adminEmail) return; // silently skip if not configured

  try {
    const s = buildOrderSummary(order);
    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: gmailUser, pass: gmailPass },
    });

    await transporter.sendMail({
      from:    `"Siraj Candles Orders" <${gmailUser}>`,
      to:      adminEmail,
      subject: `🛍️ New Order #${s.orderId} — ${s.customerName} — ${s.total} EGP`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="color: #BE185D;">🛍️ New Order — Siraj Candles</h2>
          <table style="width:100%; border-collapse:collapse; margin-bottom:16px;">
            <tr><td style="padding:6px; color:#6B4A6E; font-weight:bold;">Customer</td><td style="padding:6px;">${s.customerName}</td></tr>
            <tr><td style="padding:6px; color:#6B4A6E; font-weight:bold;">Phone</td><td style="padding:6px;">${s.customerPhone}</td></tr>
            <tr><td style="padding:6px; color:#6B4A6E; font-weight:bold;">City</td><td style="padding:6px;">${s.customerCity}</td></tr>
            <tr><td style="padding:6px; color:#6B4A6E; font-weight:bold;">Payment</td><td style="padding:6px;">${s.payment}</td></tr>
            <tr><td style="padding:6px; color:#6B4A6E; font-weight:bold;">Order ID</td><td style="padding:6px;">#${s.orderId}</td></tr>
          </table>
          <h3 style="color:#BE185D;">Items Ordered</h3>
          <pre style="background:#FFF0F6; padding:12px; border-radius:8px; font-size:14px;">${s.itemLines}</pre>
          <table style="width:100%; margin-top:12px;">
            ${s.discountCode ? `<tr><td style="color:#059669;">Discount (${s.discountCode})</td><td style="text-align:right; color:#059669;">-${s.discount} EGP</td></tr>` : ''}
            <tr><td>Shipping</td><td style="text-align:right;">${s.shipping} EGP</td></tr>
            <tr style="font-size:18px; font-weight:bold; color:#BE185D;">
              <td>Total</td><td style="text-align:right;">${s.total} EGP</td>
            </tr>
          </table>
          <p style="margin-top:20px; color:#6B4A6E; font-size:12px;">
            Log in to your <a href="https://sirajcare.com/admin-upload" style="color:#BE185D;">admin dashboard</a> to confirm this order.
          </p>
        </div>
      `,
    });
  } catch (err) {
    console.error('Email notification failed:', err.message);
    // Never block the order response — just log and continue
  }
};


// A bundle has NO stock of its own: whether it can be sold depends only on the products linked
// inside it (burner, wax melts, ...). This checks every linked slot WITHOUT changing anything and
// returns a customer-friendly message for the first problem, or null if the bundle can be sold.
const findBundleStockProblem = async (product, item) => {
    const label = product.bundleName || product.name_en || product.name || 'This bundle';
    const qty = Number(item.quantity) || 1;
    for (const bItem of (product.bundleItems || [])) {
        if (!bItem.linkedProductId) continue;
        const linkedProd = await Product.findById(bItem.linkedProductId);
        if (!linkedProd) continue;
        const slotName = bItem.subProductName || linkedProd.name_en || linkedProd.name;
        if (linkedProd.variants && linkedProd.variants.length > 0) {
            let matched = null;
            for (const custString of (item.customization || [])) {
                matched = linkedProd.variants.find(v => String(custString).includes(v.variantName));
                if (matched) break;
            }
            if (!matched) return `Please choose an option for "${slotName}" in ${label} and try again.`;
            const available = matched.stockOnline !== undefined ? matched.stockOnline : matched.stock;
            if (available < qty) return `Sorry, "${slotName}" (${matched.variantName}) in ${label} just sold out. Please pick another option.`;
        } else {
            const available = linkedProd.stockOnline !== undefined ? linkedProd.stockOnline : linkedProd.stock;
            if (available < qty) return `Sorry, "${slotName}" in ${label} just sold out.`;
        }
    }
    return null;
};

// --- 1. CREATE ORDER (User Side) ---
export const createOrder = async (req, res) => {
    try {
        console.log("--- INCOMING ORDER REQUEST ---", req.body);
        const { customerInfo, items, discountCode, discountAmount, shippingFee } = req.body;
        // Cash on delivery has been removed: every order is paid by deposit + balance (InstaPay).
        // Whatever an old cached page sends, it is recorded as an online (transfer) payment.
        let paymentMethod = 'Online';
        // If the Order model restricts paymentMethod to a fixed list that lacks 'Online', pick the
        // closest allowed value instead of rejecting the customer's order, and say so in the log.
        const pmEnum = Order.schema.path('paymentMethod')?.enumValues;
        if (pmEnum && pmEnum.length && !pmEnum.includes(paymentMethod)) {
            paymentMethod = pmEnum.find(v => /online|instapay|transfer|wallet|deposit/i.test(v)) || pmEnum[0];
            console.warn(`Order model does not allow paymentMethod "Online"; using "${paymentMethod}". Add "Online" to the Order schema enum.`);
        }

        if (!items || items.length === 0) {
            console.error("Order failed: No items provided");
            return res.status(400).json({ message: "No order items provided" });
        }

        // Check every bundle's linked products first, so a problem is reported before anything is deducted.
        for (const item of items) {
            const p = await Product.findById(item.productId);
            if (p && p.productType === 'Bundle') {
                const problem = await findBundleStockProblem(p, item);
                if (problem) {
                    console.error(`Order failed: ${problem}`);
                    return res.status(400).json({ message: problem });
                }
            }
        }

        let calculatedSubtotal = 0;
        const finalItems = [];

        for (const item of items) {
            const product = await Product.findById(item.productId);
            if (!product) {
                console.error(`Order failed: Product not found (${item.name})`);
                return res.status(404).json({ message: `Product not found: ${item.name}` });
            }

            let priceToUse = product.price_egp;
            const hasVariants = product.variants && product.variants.length > 0;

            if (hasVariants) {
                // A varianted product MUST resolve to a real variant — no fallback to the
                // parent's own stock field, which isn't kept live for variant products and
                // is exactly what let sold-out variants (e.g. fresheners) still get purchased.
                const variant = product.variants.find(v => v.variantName === item.variantName);
                if (!variant) {
                    console.error(`Order failed: No matching variant "${item.variantName}" for ${product.name}`);
                    return res.status(400).json({ message: `Please select a valid option for ${product.name} and try again.` });
                }

                const stockAvailable = variant.stockOnline !== undefined ? variant.stockOnline : variant.stock;
                if (stockAvailable < item.quantity) {
                    console.error(`Order failed: Insufficient stock for ${product.name} (${item.variantName})`);
                    return res.status(400).json({ message: `Insufficient stock for ${product.name} (${item.variantName}).` });
                }

                // Deduct from stockOnline (or stock if stockOnline not set)
                if (variant.stockOnline !== undefined) {
                    variant.stockOnline -= item.quantity;
                } else {
                    variant.stock -= item.quantity;
                }
                // Keep legacy stock synced for backward compatibility
                variant.stock = variant.stockOnline !== undefined ? variant.stockOnline : variant.stock;
                priceToUse = variant.price;
                // Also sync main stock so listing page reflects reality
                product.stock = product.variants.reduce((sum, v) => sum + (v.stockOnline !== undefined ? v.stockOnline : v.stock), 0);

            } else if (product.productType === 'Bundle') {
                // Bundles have no stock of their own (the admin form has no stock field for them).
                // Availability was already verified from the linked products above, and the linked
                // products' stock is deducted further down.
            } else {
                // --- Simple product, no variants ---
                const stockAvailable = product.stockOnline !== undefined ? product.stockOnline : product.stock;
                if (stockAvailable < item.quantity) {
                    console.error(`Order failed: Insufficient stock for product ${product.name}`);
                    return res.status(400).json({ message: `Insufficient stock for ${product.name}.` });
                }
                if (product.stockOnline !== undefined) {
                    product.stockOnline -= item.quantity;
                } else {
                    product.stock -= item.quantity;
                }
                product.stock = product.stockOnline !== undefined ? product.stockOnline : product.stock;
            }

            await product.save();
            calculatedSubtotal += priceToUse * item.quantity;

            // --- Deduct Inventory from Linked Bundle Items ---
            if (product.productType === 'Bundle' && product.bundleItems && product.bundleItems.length > 0) {
                for (const bItem of product.bundleItems) {
                    if (bItem.linkedProductId) {
                        const linkedProd = await Product.findById(bItem.linkedProductId);
                        if (linkedProd) {
                            const linkedHasVariants = linkedProd.variants && linkedProd.variants.length > 0;
                            let linkedVariantDeducted = false;

                            if (linkedHasVariants) {
                                // A varianted linked product MUST resolve to a real variant —
                                // same rule as the main stock check. No fallback to the parent's
                                // own stock field, which isn't kept live for variant products.
                                let matchedVariant = null;
                                if (item.customization && item.customization.length > 0) {
                                    for (const custString of item.customization) {
                                        matchedVariant = linkedProd.variants.find(v => custString.includes(v.variantName));
                                        if (matchedVariant) break;
                                    }
                                }

                                if (!matchedVariant) {
                                    console.error(`Order failed: No matching scent/variant selected for bundle item ${bItem.subProductName}`);
                                    return res.status(400).json({ message: `Please select a valid option for ${bItem.subProductName} and try again.` });
                                }

                                const linkedStock = matchedVariant.stockOnline !== undefined ? matchedVariant.stockOnline : matchedVariant.stock;
                                if (linkedStock < item.quantity) {
                                    console.error(`Order failed: Insufficient stock for bundle item ${bItem.subProductName} (${matchedVariant.variantName})`);
                                    return res.status(400).json({ message: `Insufficient stock for ${bItem.subProductName} (${matchedVariant.variantName}).` });
                                }

                                if (matchedVariant.stockOnline !== undefined) matchedVariant.stockOnline -= item.quantity;
                                else matchedVariant.stock -= item.quantity;
                                matchedVariant.stock = matchedVariant.stockOnline !== undefined ? matchedVariant.stockOnline : matchedVariant.stock;
                                linkedProd.stock = linkedProd.variants.reduce((sum, v) => sum + (v.stockOnline !== undefined ? v.stockOnline : v.stock), 0);
                                linkedVariantDeducted = true;

                            } else {
                                // --- Linked product has no variants — check its own stock directly ---
                                const linkedStock = linkedProd.stockOnline !== undefined ? linkedProd.stockOnline : linkedProd.stock;
                                if (linkedStock < item.quantity) {
                                    console.error(`Order failed: Insufficient stock for bundle item ${bItem.subProductName}`);
                                    return res.status(400).json({ message: `Insufficient stock for bundle item ${bItem.subProductName}.` });
                                }
                                if (linkedProd.stockOnline !== undefined) linkedProd.stockOnline -= item.quantity;
                                else linkedProd.stock -= item.quantity;
                                linkedProd.stock = linkedProd.stockOnline !== undefined ? linkedProd.stockOnline : linkedProd.stock;
                                linkedVariantDeducted = true;
                            }

                            if (linkedVariantDeducted) await linkedProd.save();
                        }
                    }
                }
            }

            const chosenVariant = item.variantName || item.variant || item.scent || item.selectedVariant || item.selectedScent || null;

            finalItems.push({
                productId: product._id,
                name: product.productType === 'Bundle' ? product.bundleName : product.name_en,
                quantity: item.quantity,
                price: priceToUse,
                variantName: chosenVariant,
                customization: item.customization || []
            });
        }

        // --- Shipping & Discount Enforcement ---
        let finalShippingFee = 0;
        if (calculatedSubtotal >= 2000) {
            finalShippingFee = 0;
        } else {
            finalShippingFee = Number(shippingFee) || 50;
        }
        
        const finalDiscountAmount = Number(discountAmount) || 0;
        const totalAmount = Math.max(0, calculatedSubtotal + finalShippingFee - finalDiscountAmount);

        console.log("Saving order to DB...");
        const order = new Order({
            customerInfo,
            items: finalItems,
            subtotal: calculatedSubtotal,
            shippingFee: finalShippingFee,
            discountAmount: finalDiscountAmount,
            discountCode: discountCode || null,
            totalAmount,
            paymentMethod,
            status: 'Pending',
        });

        const createdOrder = await order.save();
        console.log("✅ ORDER SAVED SUCCESSFULLY! ID:", createdOrder._id);

        // Fire notifications — non-blocking, never delay the customer response
        notifyNewOrder(createdOrder).catch(e => console.error('Order alert error:', e));
        sendEmailNotification(createdOrder).catch(e => console.error('Email error:', e));

        // Server-side Meta Purchase (deduplicated with the browser pixel by event id = order id).
        // Fire-and-forget: it can never delay or fail the customer's order.
        sendMetaPurchase({ req, order: createdOrder, tracking: req.body.tracking || {} })
            .catch(e => console.error('Meta CAPI error:', e));

        // Work out the deposit from the admin-editable rule so the customer sees the same
        // number the shop owner will ask for. Never fails the order if settings can't be read.
        let deposit = null;
        try {
            const st = await SiteSettings.findOne().sort({ updatedAt: -1 }).select('payment');
            const p = st?.payment;
            if (p && p.depositEnabled) {
                const raw = p.depositType === 'fixed' ? Number(p.depositValue) : (totalAmount * Number(p.depositValue)) / 100;
                const amount = Math.min(totalAmount, Math.max(0, Math.ceil(raw || 0)));
                deposit = { amount, balance: totalAmount - amount };
            }
        } catch (e) { console.error('Deposit calc failed:', e.message); }

        res.status(201).json({ message: "Order created successfully", orderId: createdOrder._id, deposit });

    } catch (error) {
        console.error("❌ CRITICAL ORDER ERROR:", error);
        res.status(500).json({ message: error.message });
    }
};

// --- 2. GET ALL ORDERS (Admin Side) ---
export const getAllOrders = async (req, res) => {
    try {
        const orders = await Order.find().sort({ createdAt: -1 });
        res.status(200).json(orders);
    } catch (error) {
        console.error("Error fetching orders:", error);
        res.status(500).json({ message: "Server error fetching orders", error: error.message });
    }
};

// --- 3. GET ORDER BY ID (Admin Side) ---
export const getOrderById = async (req, res) => {
    try {
        const order = await Order.findById(req.params.id);
        if (!order) {
            return res.status(404).json({ message: 'Order not found.' });
        }
        res.status(200).json(order);
    } catch (error) {
        console.error('Error fetching order by ID:', error);
        if (error.kind === 'ObjectId') {
            return res.status(400).json({ message: 'Invalid order ID format.' });
        }
        res.status(500).json({ message: 'Failed to fetch order details.', error: error.message });
    }
};

// --- 4. UPDATE STATUS (Admin Side) ---
export const updateOrderStatus = async (req, res) => {
    try {
        const { status } = req.body;
        const allowedStatuses = ['Pending', 'Processing', 'Shipped', 'Delivered', 'Cancelled'];
        if (!status || !allowedStatuses.includes(status)) {
            return res.status(400).json({ message: `Invalid status. Must be one of: ${allowedStatuses.join(', ')}` });
        }
        const order = await Order.findById(req.params.id);
        if (!order) {
            return res.status(404).json({ message: 'Order not found.' });
        }
        order.status = status;
        const updatedOrder = await order.save();
        res.status(200).json({
            message: 'Order status updated successfully!',
            order: updatedOrder
        });
    } catch (error) {
        console.error('Error updating order status:', error);
        if (error.kind === 'ObjectId') {
            return res.status(400).json({ message: 'Invalid order ID format.' });
        }
        res.status(500).json({ message: 'Failed to update order status.', error: error.message });
    }
};