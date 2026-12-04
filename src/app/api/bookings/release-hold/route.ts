import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/auth";
import { lockBookingSlot } from "@/lib/booking-store";
import { getRazorpayOrderPayments } from "@/lib/razorpay";
import { fulfillBooking } from "@/lib/razorpay-fulfillment";

export const runtime = "nodejs";

const requestSchema = z.object({
  bookingId: z.string().min(1),
});

export async function POST(request: Request) {
  const user = await getCurrentUser();

  if (!user) {
    return Response.json({ error: "Sign in required." }, { status: 401 });
  }

  let body: unknown;

  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid request body." }, { status: 400 });
  }

  const parsed = requestSchema.safeParse(body);

  if (!parsed.success) {
    return Response.json({ error: "Invalid booking ID." }, { status: 400 });
  }

  const bookingId = parsed.data.bookingId;

  try {
    const booking = await prisma.booking.findFirst({
      where: {
        id: bookingId,
        userId: user.id,
      },
      include: {
        payment: true,
      },
    });

    if (!booking) {
      return Response.json({ error: "Booking not found." }, { status: 404 });
    }

    if (booking.status === "CONFIRMED") {
      return Response.json({
        released: false,
        confirmed: true,
        status: "CONFIRMED",
      });
    }

    if (booking.status === "CANCELLED") {
      return Response.json({
        released: true,
        status: "CANCELLED",
      });
    }

    const payment = booking.payment;

    if (!payment) {
      return Response.json(
        { error: "Booking payment record missing." },
        { status: 409 },
      );
    }

    if (payment.status === "PAID") {
      return Response.json({
        released: false,
        confirmed: true,
        status: "CONFIRMED",
      });
    }

    if (!payment.providerOrderId) {
      return Response.json({
        released: false,
        status: "RECONCILIATION_REQUIRED",
        error: "Payment order is not ready for release.",
      });
    }

    // Check the real payment status with Razorpay.
    const remotePayments = await getRazorpayOrderPayments(
      payment.providerOrderId,
    );

    const capturedPayment = remotePayments.find(
      (item) => item.status === "captured",
    );

    if (capturedPayment) {
      await fulfillBooking(payment.providerOrderId, capturedPayment.id);

      return Response.json({
        released: false,
        confirmed: true,
        status: "CONFIRMED",
      });
    }

    // Never release when Razorpay has an in-progress
    // or authorized payment.
    const hasUnresolvedPayment = remotePayments.some(
      (item) => item.status !== "failed" && item.status !== "refunded",
    );

    if (hasUnresolvedPayment) {
      return Response.json({
        released: false,
        status: "PAYMENT_PROCESSING",
      });
    }

    // The payment is not currently in progress.
    // Recheck local state under the slot lock.
    const released = await prisma.$transaction(
      async (tx) => {
        await lockBookingSlot(tx, booking.availabilityId);

        const current = await tx.booking.findUnique({
          where: { id: bookingId },
          include: { payment: true },
        });

        if (
          !current ||
          current.userId !== user.id ||
          current.status !== "PENDING" ||
          !current.payment ||
          current.payment.id !== payment.id ||
          current.payment.providerOrderId !== payment.providerOrderId ||
          current.payment.status !== "CREATED" ||
          current.payment.providerPaymentId !== null
        ) {
          return false;
        }

        const paymentUpdate = await tx.payment.updateMany({
          where: {
            id: current.payment.id,
            status: "CREATED",
            providerPaymentId: null,
          },
          data: {
            status: "CANCELLED",
          },
        });

        if (paymentUpdate.count !== 1) {
          return false;
        }

        const bookingUpdate = await tx.booking.updateMany({
          where: {
            id: bookingId,
            status: "PENDING",
          },
          data: {
            status: "CANCELLED",
            cancelledAt: new Date(),
            holdExpiresAt: null,
          },
        });

        if (bookingUpdate.count !== 1) {
          throw new Error("Booking changed during cancellation.");
        }

        return true;
      },
      {
        maxWait: 10000,
        timeout: 15000,
      },
    );

    return Response.json({
      released,
      status: released ? "CANCELLED" : "RECONCILIATION_REQUIRED",
    });
  } catch (error) {
    console.error("Booking hold release failed:", error);

    return Response.json(
      {
        released: false,
        error:
          "Payment status could not be safely verified. " +
          "The booking has not been released.",
      },
      { status: 503 },
    );
  }
}
