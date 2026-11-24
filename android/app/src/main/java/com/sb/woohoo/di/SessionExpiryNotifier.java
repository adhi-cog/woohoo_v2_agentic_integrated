package com.sb.woohoo.di;

import android.os.Handler;
import android.os.Looper;

import com.sb.woohoo.custom.LoggerWrapper;

/**
 * Carries one fact from the network layer up to the UI: the stored credentials are dead and no
 * amount of retrying will revive them, so the only way forward is a fresh sign-in.
 *
 * <p>{@link TokenAuthenticator} runs on an OkHttp worker thread with no Activity in reach, and the
 * UI has no business knowing about refresh tokens. This sits between them.
 *
 * <p>The expiry is <em>latched</em> rather than merely broadcast. A session usually dies while the
 * app is idle - a room display left alone overnight, no listener attached - so an event delivered
 * at that moment would land nowhere and the app would wake up still believing it was signed in.
 * Latching means the next listener to attach is told immediately, however late it arrives.
 *
 * <p>The latch also stops the hammering: once a refresh has been definitively rejected,
 * {@link #isExpired()} keeps the authenticator from posting a refresh it already knows will fail.
 * The latch lives in memory rather than preferences on purpose - a process restart should be free
 * to try once more, in case the rejection was the server's problem rather than the token's.
 */
public final class SessionExpiryNotifier {

    private static final String TAG = SessionExpiryNotifier.class.getSimpleName();

    public interface Listener {
        /**
         * @param reason Server-supplied explanation, for the log. Never shown verbatim to a guest.
         */
        void onSessionExpired(String reason);
    }

    private static final Object LOCK = new Object();

    private static boolean expired = false;
    private static String reason = null;
    private static Listener listener = null;

    private SessionExpiryNotifier() {
    }

    /**
     * Called when a token refresh has been rejected outright. Idempotent: the first reason wins,
     * and repeat calls neither re-notify nor overwrite it. That matters because a dying session
     * fails several in-flight calls at once, and each would otherwise announce the same news.
     */
    public static void notifyExpired(String why) {
        final Listener toCall;
        synchronized (LOCK) {
            if (expired) {
                return;
            }
            expired = true;
            reason = why;
            toCall = listener;
        }
        LoggerWrapper.i(TAG, "session expired, re-authentication required : " + why);
        dispatch(toCall, why);
    }

    /**
     * Attaches the UI. If the session already expired - the common case, because it dies while
     * nothing is listening - the listener is told straight away.
     */
    public static void setListener(Listener l) {
        final boolean alreadyExpired;
        final String why;
        synchronized (LOCK) {
            listener = l;
            alreadyExpired = expired;
            why = reason;
        }
        if (alreadyExpired && l != null) {
            dispatch(l, why);
        }
    }

    /**
     * Detaches {@code l}, but only if it is still the current listener, so an Activity being torn
     * down cannot unregister the one that has already replaced it.
     */
    public static void clearListener(Listener l) {
        synchronized (LOCK) {
            if (listener == l) {
                listener = null;
            }
        }
    }

    /** True once a refresh has been definitively rejected and not yet resolved by a sign-in. */
    public static boolean isExpired() {
        synchronized (LOCK) {
            return expired;
        }
    }

    public static String expiryReason() {
        synchronized (LOCK) {
            return reason;
        }
    }

    /** Called when fresh credentials arrive, from a sign-in or from a successful refresh. */
    public static void reset() {
        synchronized (LOCK) {
            if (!expired) {
                return;
            }
            expired = false;
            reason = null;
        }
        LoggerWrapper.i(TAG, "session restored");
    }

    private static void dispatch(final Listener l, final String why) {
        if (l == null) {
            return;
        }
        final Handler main = mainHandler();
        if (main == null) {
            l.onSessionExpired(why);
            return;
        }
        main.post(() -> l.onSessionExpired(why));
    }

    /**
     * The main-thread handler, or null where there is no Looper - under JVM unit tests. Built on
     * demand rather than held in a static field, so that merely loading this class (which the
     * network layer does on any 401) cannot fail for want of a Looper.
     */
    private static Handler mainHandler() {
        try {
            final Looper looper = Looper.getMainLooper();
            return looper == null ? null : new Handler(looper);
        } catch (RuntimeException noAndroidRuntime) {
            return null;
        }
    }
}
