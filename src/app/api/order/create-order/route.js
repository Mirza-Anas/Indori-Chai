import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import {
  MetaInfo,
  PrefillUserLoginDetails,
  StandardCheckoutPayRequest,
} from "@phonepe-pg/pg-sdk-node";
import { wcApi } from "@/server/woocommerce";
import { upsertCustomer } from "@/server/woocommerce-customer";
import { phonePeClient } from "@/server/phonepe-class";
import { COD_CHARGE, SHIPPING_CHARGE } from "@/lib/order-charges";

const baseUrl = process.env.WOO_API_URL;

const PAYMENT_METHODS = {
  cod: {
    payment_method: "cod",
    payment_method_title: "Cash on Delivery",
    status: "processing",
    set_paid: false,
  },
  online: {
    payment_method: "online",
    payment_method_title: "Online Payment",
    status: "pending",
    set_paid: false,
  },
};

const parseId = (value) => {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
};

const buildAddress = (address = {}) => ({
  first_name: address.first_name || "",
  last_name: address.last_name || "",
  company: address.company || "",
  address_1: address.address_1 || "",
  address_2: address.address_2 || "",
  city: address.city || "",
  state: address.state || "",
  postcode: address.postcode || "",
  // WooCommerce expects the ISO 3166-1 alpha-2 country code.
  country: "IN",
  email: address.email || "",
  phone: address.phone || "",
});

const fetchProductPricing = async (item) => {
  const productId = parseId(item?.product_id);
  const variationId = parseId(item?.variation_id);
  const quantity = Number(item?.quantity || 1);

  if (!productId || quantity <= 0) {
    throw new Error("Each item must have a valid product_id and quantity");
  }

  const productResponse = await wcApi.get(`${baseUrl}/products/${productId}`);
  const product = productResponse.data;

  if (!product) {
    throw new Error(`Product ${productId} not found`);
  }

  if (variationId) {
    const variationResponse = await wcApi.get(
      `${baseUrl}/products/${productId}/variations/${variationId}`
    );
    const variation = variationResponse.data;

    if (!variation) {
      throw new Error(`Variation ${variationId} not found for product ${productId}`);
    }

    return {
      product_id: productId,
      variation_id: variationId,
      quantity,
      name: product.name,
      price: Number(variation.price || variation.regular_price || 0),
    };
  }

  return {
    product_id: productId,
    quantity,
    name: product.name,
    price: Number(product.price || product.regular_price || 0),
  };
};

const getNonTaxableFlatRateInstance = async () => {
  const { data: zones = [] } = await wcApi.get(`${baseUrl}/shipping/zones`);
  const zoneIds = [
    ...new Set([
      0,
      ...zones
        .map((zone) => Number(zone.id))
        .filter((zoneId) => Number.isInteger(zoneId) && zoneId >= 0),
    ]),
  ];
  const methodsByZone = await Promise.all(
    zoneIds.map(async (zoneId) => {
      const { data: methods = [] } = await wcApi.get(
        `${baseUrl}/shipping/zones/${zoneId}/methods`
      );
      return methods;
    })
  );

  const method = methodsByZone
    .flat()
    .find(
      (item) =>
        item?.enabled === true &&
        item?.method_id === "flat_rate" &&
        item?.settings?.tax_status?.value === "none" &&
        Number.isInteger(Number(item?.instance_id)) &&
        Number(item.instance_id) > 0
    );

  if (!method) {
    throw new Error(
      "Configure an enabled WooCommerce Flat rate shipping method with Tax status set to None."
    );
  }

  return String(method.instance_id);
};

export const POST = async (request) => {
  try {
    const payload = await request.json();
    const {
      billing = {},
      shipping = {},
      items = [],
      payment_method,
      customer_id,
      customer_note = "",
    } = payload || {};

    if (!Array.isArray(items) || items.length === 0) {
      return NextResponse.json(
        { error: "At least one order item is required" },
        { status: 400 }
      );
    }

    const paymentConfig = PAYMENT_METHODS[payment_method];

    if (!paymentConfig) {
      return NextResponse.json(
        { error: "Invalid payment method" },
        { status: 400 }
      );
    }

    const merchantOrderId =
      payment_method === "online" ? `order-${randomUUID()}` : null;

    const lineItems = await Promise.all(items.map(fetchProductPricing));
    const shippingInstanceId = await getNonTaxableFlatRateInstance();
    const customerEmail = String(
      billing.email || shipping.email || payload?.customer_email || ""
    ).trim().toLowerCase();

    if (!customerEmail) {
      return NextResponse.json(
        { error: "Customer email is required" },
        { status: 400 }
      );
    }

    const syncedCustomer = await upsertCustomer({
      customerId: parseId(customer_id),
      email: customerEmail,
      first_name: billing.first_name || shipping.first_name || "",
      last_name: billing.last_name || shipping.last_name || "",
      billing: buildAddress(billing),
      shipping: buildAddress(shipping),
    });

    const orderData = {
      payment_method: paymentConfig.payment_method,
      payment_method_title: paymentConfig.payment_method_title,
      set_paid: paymentConfig.set_paid,
      status: paymentConfig.status,
      customer_id: syncedCustomer?.id || undefined,
      billing: buildAddress(billing),
      shipping: buildAddress(shipping),
      customer_note,
      ...(merchantOrderId
        ? {
            meta_data: [
              {
                key: "phonepe_merchant_order_id",
                value: merchantOrderId,
              },
              {
                key: "phonepe_payment_attempt",
                value: "1",
              },
            ],
          }
        : {}),
      line_items: lineItems.map((item) => ({
        product_id: item.product_id,
        quantity: item.quantity,
        ...(item.variation_id ? { variation_id: item.variation_id } : {}),
      })),
      shipping_lines: [
        {
          method_id: "flat_rate",
          instance_id: shippingInstanceId,
          method_title: "Shipping",
          total: SHIPPING_CHARGE.toFixed(2),
        },
      ],
      fee_lines:
        payment_method === "cod"
          ? [
              {
                name: "Cash on delivery fee",
                tax_status: "none",
                total: COD_CHARGE.toFixed(2),
              },
            ]
          : [],
    };

    const { data } = await wcApi.post(`${baseUrl}/orders`, orderData);

    if (payment_method === "online") {
      const amountInPaise = Math.round(Number(data.total || 0) * 100);
      const phoneNumber = String(
        billing.phone || shipping.phone || ""
      ).trim();
      const redirectUrl = new URL(
        `/user/orders/${data.id}`,
        request.url
      ).toString();

      if (!amountInPaise) {
        throw new Error("Order total must be greater than zero");
      }

      const payRequestBuilder = StandardCheckoutPayRequest.builder()
        .merchantOrderId(merchantOrderId)
        .amount(amountInPaise)
        .redirectUrl(redirectUrl)
        .expireAfter(3600)
        .message(`Payment for order ${data.id}`);

      if (phoneNumber) {
        payRequestBuilder.prefillUserLoginDetails(
          PrefillUserLoginDetails.builder()
            .phoneNumber(phoneNumber)
            .build()
        );
      }

      payRequestBuilder.metaInfo(
        MetaInfo.builder()
          .udf1(String(data.id))
          .udf2(merchantOrderId)
          .build()
      );

      const paymentResponse = await phonePeClient.pay(
        payRequestBuilder.build()
      );
      const checkoutPageUrl =
        paymentResponse?.redirectUrl || paymentResponse?.redirect_url;

      if (!checkoutPageUrl) {
        throw new Error("PhonePe did not return a checkout URL");
      }

      return NextResponse.json(
        {
          message: "Order created and payment initiated",
          order: data,
          payment: {
            provider: "phonepe",
            merchantOrderId,
            redirectUrl: checkoutPageUrl,
          },
        },
        { status: 201 }
      );
    }

    return NextResponse.json(
      {
        message: "Order created successfully",
        order: data,
      },
      { status: 201 }
    );
  } catch (error) {
    console.error("Error creating order:", error?.response?.data || error);

    const status = error?.response?.status || 500;
    const message =
      error?.response?.data?.message ||
      error?.message ||
      "Failed to create order";

    return NextResponse.json({ error: message }, { status });
  }
};
