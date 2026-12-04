import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { lockBookingSlot } from "@/lib/booking-store";
import { getCurrentUser } from "@/lib/auth";

import {
  cancelDatabaseBooking,
  createDatabaseBooking,
  ensureBookingMeeting,
  getDatabaseBooking,
  getDatabasePaymentForBooking,
  listDatabaseBookings,
  rescheduleDatabaseBooking,
  setDatabasePaymentOrder,
  syncCancelledBookingCalendar,
  syncRescheduledBookingCalendar,
} from "@/lib/booking-store";

import { jsonError } from "@/lib/http";
import { createRazorpayOrder, publicRazorpayKey } from "@/lib/razorpay";

function serializeBooking(booking: any) {
  return {
    id: booking.id,
    reference: booking.reference,
    userId: booking.userId,
    programId: booking.programId,
    availabilityId: booking.availabilityId,
    status: booking.status,

    paymentStatus: booking.payment?.status ?? undefined,

    createdAt:
      booking.createdAt instanceof Date
        ? booking.createdAt.toISOString()
        : booking.createdAt,

    cancelledAt: booking.cancelledAt
      ? booking.cancelledAt instanceof Date
        ? booking.cancelledAt.toISOString()
        : booking.cancelledAt
      : undefined,

    rescheduledFrom: booking.rescheduledFromId ?? undefined,

    rescheduleCount: booking.rescheduleCount,

    accessUrl: booking.accessUrl ?? undefined,

    accessInstructions: booking.accessInstructions ?? undefined,
  };
}

export async function GET() {
  const user = await getCurrentUser();

  if (!user) {
    return jsonError("Sign in required.", 401);
  }

  const bookings =
    user.role === "ADMIN"
      ? await listDatabaseBookings()
      : await listDatabaseBookings(user.id);

  return Response.json({
    bookings: bookings.map(serializeBooking),
  });
}

export async function POST(request: Request) {
  const user = await getCurrentUser();

  if (!user) {
    return jsonError("Sign in required.", 401);
  }

  let body: unknown;

  try {
    body = await request.json();
  } catch {
    return jsonError("Invalid request body.", 400);
  }

  const parsed = z
    .object({
      programId: z.string().min(1),
      availabilityId: z.string().min(1),
    })
    .safeParse(body);

  if (!parsed.success) {
    return jsonError("Choose a valid offering and time.", 400);
  }

  const result = await createDatabaseBooking({
    userId: user.id,
    programId: parsed.data.programId,
    availabilityId: parsed.data.availabilityId,
  });

  if ("error" in result) {
    return jsonError(String(result.error), 409);
  }

  if (result.booking.status === "CONFIRMED") {
    try {
      await ensureBookingMeeting(result.booking.id);
    } catch (error) {
      console.error("Google Meet creation failed:", error);
    }
  }

  let payment = await getDatabasePaymentForBooking(result.booking.id);

  if (payment) {
    try {
      const order = await createRazorpayOrder(
        payment.amountInr,
        result.booking.reference,
      );

      // Razorpay returns order.id, not order.orderId.
      payment = await setDatabasePaymentOrder(result.booking.id, order.id);
    } catch (error) {
      console.error("Razorpay order creation failed:", error);

      // Only release when no Razorpay order was
      // successfully attached to this booking.
      const currentPayment = await prisma.payment.findUnique({
        where: {
          bookingId: result.booking.id,
        },
      });

      if (
        currentPayment &&
        !currentPayment.providerOrderId &&
        currentPayment.status === "CREATED"
      ) {
        await prisma.$transaction(async (tx) => {
          await lockBookingSlot(tx, result.booking.availabilityId);

          const current = await tx.payment.findUnique({
            where: {
              bookingId: result.booking.id,
            },
            include: {
              booking: true,
            },
          });

          if (
            !current ||
            current.providerOrderId ||
            current.status !== "CREATED" ||
            current.booking.status !== "PENDING"
          ) {
            return;
          }

          await tx.payment.update({
            where: { id: current.id },
            data: { status: "CANCELLED" },
          });

          await tx.booking.update({
            where: { id: result.booking.id },
            data: {
              status: "CANCELLED",
              cancelledAt: new Date(),
              holdExpiresAt: null,
            },
          });
        });
      }

      return jsonError(
        "Payment checkout could not be started. " +
          "Please refresh and try again.",
        502,
      );
    }
  }

  const refreshedBooking = await getDatabaseBooking(result.booking.id);

  return Response.json(
    {
      booking: serializeBooking({
        ...(refreshedBooking || result.booking),
        payment,
      }),
      payment: payment
        ? {
            orderId: payment.providerOrderId,
            amountInr: payment.amountInr,
            keyId: publicRazorpayKey(),
          }
        : undefined,
    },
    { status: 201 },
  );
}

export async function PATCH(request: Request) {
  const user = await getCurrentUser();

  if (!user) {
    return jsonError("Sign in required.", 401);
  }

  const parsed = z
    .object({
      bookingId: z.string(),

      action: z.enum(["cancel", "reschedule"]),

      availabilityId: z.string().optional(),
    })
    .safeParse(await request.json());

  if (!parsed.success) {
    return jsonError("Provide a valid booking action.");
  }

  const isAdmin = user.role === "ADMIN";

  const result =
    parsed.data.action === "cancel"
      ? await cancelDatabaseBooking(parsed.data.bookingId, user.id, isAdmin)
      : parsed.data.availabilityId
        ? await rescheduleDatabaseBooking(
            parsed.data.bookingId,
            user.id,
            parsed.data.availabilityId,
            isAdmin,
          )
        : {
            error: "INVALID_RESCHEDULE" as const,
          };

  if ("error" in result && result.error) {
    const messages: Record<string, string> = {
      CANCELLATION_WINDOW_CLOSED:
        "Cancellation is only available before the configured notice window.",

      RESCHEDULE_LIMIT_REACHED:
        "This booking has reached its rescheduling limit.",

      SLOT_ALREADY_BOOKED: "That time was just claimed by someone else.",

      INVALID_RESCHEDULE: "Choose an available replacement time.",

      NOT_FOUND: "Booking not found.",

      SLOT_UNAVAILABLE: "That time is no longer available.",
    };

    const errorCode = String(result.error);

    return jsonError(
      messages[errorCode] || "Booking could not be updated.",
      409,
    );
  }

  try {
    if (parsed.data.action === "cancel") {
      await syncCancelledBookingCalendar(result.booking.id);
    }

    if (parsed.data.action === "reschedule") {
      await syncRescheduledBookingCalendar(result.booking.id);
    }
  } catch (error) {
    console.error("Google Calendar synchronization failed:", error);
  }

  return Response.json({
    booking: serializeBooking(result.booking),
  });
}
