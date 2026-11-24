package com.sb.woohoo.di;

import android.content.Context;

import com.sb.woohoo.custom.LoggerWrapper;
import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sb.woohoo.BuildConfig;
import com.sb.woohoo.WooHooApp;
import com.sb.woohoo.data.TokenRefreshData;
import com.sb.woohoo.data.TokenRefreshModel;
import com.sb.woohoo.data.prefs.SharedPrefsHelper;
import com.sb.woohoo.data.prefs.SharedPrefsKey;

import java.util.concurrent.TimeUnit;

import javax.annotation.Nullable;

import androidx.annotation.NonNull;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okhttp3.Route;

/**
 * Renews an expired session token when the server rejects a call with 401.
 *
 * <p>OkHttp calls an {@link okhttp3.Authenticator} only on a 401 (or 407 for a proxy), and reads
 * the return value as an instruction: a {@link Request} means "retry this", {@code null} means
 * "give up and hand the 401 to the caller". Returning a request the server has already rejected is
 * therefore not a fallback - it is an instruction to repeat a known failure, which OkHttp obeys up
 * to its own follow-up ceiling and only then reports an error. That turns one dead token into tens
 * of pointless round trips and an error with no connection to the real cause.
 *
 * <p>The decision is split into two pure functions, {@link #beforeRefresh} and
 * {@link #afterRefresh}, with the I/O around them. They are separate so the choice can be tested
 * without a server, a Looper or a preferences file - see {@code TokenAuthenticatorDecisionTest},
 * which pins down the one rule this class exists to keep: <em>never retry with a token the server
 * has already rejected.</em>
 */
public class TokenAuthenticator implements okhttp3.Authenticator {

    private static final String TAG = TokenAuthenticator.class.getSimpleName();

    /** One refresh attempt per request chain. Past this, the token is not what is wrong. */
    static final int MAX_ATTEMPTS = 2;

    private static final MediaType JSON = MediaType.parse("application/json; charset=utf-8");

    /**
     * Shared, because the previous code built an {@code OkHttpClient} per refresh - each with its
     * own connection pool and dispatcher threads - so a 401 storm built dozens of them.
     */
    private static final OkHttpClient REFRESH_CLIENT = new OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .build();

    private final Context context;

    public TokenAuthenticator(Context context) {
        this.context = context;
    }

    /**
     * Every way this class can answer OkHttp. Naming them, rather than returning a request or
     * null from a tangle of branches, is what makes "retry with the token that just failed"
     * impossible to express: the only two retry outcomes both name a <em>different</em> token.
     */
    enum Decision {
        /** Retried once already, or no preferences to read. Hand the 401 to the caller. */
        GIVE_UP,
        /** Another call refreshed while this one queued. Use what it stored. */
        RETRY_WITH_STORED_TOKEN,
        /** A refresh was already refused; do not ask again until a sign-in. */
        GIVE_UP_ALREADY_LATCHED,
        /** Credentials are unusable and will stay so. Latch expiry and send the user to sign in. */
        GIVE_UP_AND_LATCH,
        /** Worth asking for a new session token. */
        ATTEMPT_REFRESH,
        /** Refresh granted. Retry with the token it returned. */
        RETRY_WITH_NEW_TOKEN,
        /** Refresh could not be reached. Fail this call, but draw no conclusion about the token. */
        GIVE_UP_TRANSIENT,
    }

    /**
     * Chooses what to do with a 401, before any refresh is attempted.
     *
     * @param responseCount  how often this request has been through the chain, counting the 401
     *                       in hand; {@code >= MAX_ATTEMPTS} means a refresh has already been
     *                       tried and did not help
     * @param attemptedToken the Authorization header the rejected request actually carried
     * @param storedToken    what preferences hold right now, which may be newer
     * @param latched        whether a refresh has already been definitively refused
     * @param refreshToken   the stored refresh token, possibly empty
     */
    static Decision beforeRefresh(int responseCount,
                                  String attemptedToken,
                                  String storedToken,
                                  boolean latched,
                                  String refreshToken) {
        if (responseCount >= MAX_ATTEMPTS) {
            return Decision.GIVE_UP;
        }
        // Several calls fail at once when a session dies, and they queue on one lock. The first
        // refreshes; without this check each of the rest would post its own refresh, and on a
        // server that rotates tokens every refresh invalidates the one before it. A stored token
        // that differs from the one this request used means that work is already done.
        if (storedToken != null && !storedToken.isEmpty() && !storedToken.equals(attemptedToken)) {
            return Decision.RETRY_WITH_STORED_TOKEN;
        }
        // A refresh already refused once will be refused again. Failing fast beats adding a
        // doomed round trip to every call the app makes until the user signs in.
        if (latched) {
            return Decision.GIVE_UP_ALREADY_LATCHED;
        }
        if (refreshToken == null || refreshToken.isEmpty()) {
            return Decision.GIVE_UP_AND_LATCH;
        }
        return Decision.ATTEMPT_REFRESH;
    }

    /**
     * Chooses what to do with the refresh server's answer.
     *
     * <p>The split between {@link Decision#GIVE_UP_TRANSIENT} and
     * {@link Decision#GIVE_UP_AND_LATCH} is the point of this method. Latching on a transient
     * failure would sign the user out every time the Wi-Fi hiccuped; not latching on a real
     * rejection is what produced the endless retry loop.
     */
    static Decision afterRefresh(RefreshOutcome outcome) {
        if (outcome.unreachable) {
            return Decision.GIVE_UP_TRANSIENT;
        }
        if (outcome.data == null) {
            return Decision.GIVE_UP_AND_LATCH;
        }
        final String token = outcome.data.getSessionToken();
        if (token == null || token.isEmpty()) {
            // A success carrying no session token breaks the server's contract, but what it means
            // for the user is identical to a rejection, so treat it as one.
            return Decision.GIVE_UP_AND_LATCH;
        }
        return Decision.RETRY_WITH_NEW_TOKEN;
    }

    @Nullable
    @Override
    public Request authenticate(@NonNull Route route, @NonNull Response response) {
        return tokenAuthenticatorCall(response);
    }

    @Nullable
    private synchronized Request tokenAuthenticatorCall(Response response) {
        final String path = response.request().url().encodedPath();

        final SharedPrefsHelper prefs = WooHooApp.getSharedPrefsHelper();
        if (prefs == null) {
            LoggerWrapper.i(TAG, "giving up on " + path + " : no preferences available");
            return null;
        }

        final String attemptedToken = response.request().header("Authorization");
        final String storedToken = prefs.get(SharedPrefsKey.PREF_KEY_SESSION_TOKEN, "");
        final String refreshToken = prefs.get(SharedPrefsKey.PREF_KEY_REFRESH_TOKEN, "");

        final Decision first = beforeRefresh(
                responseCount(response),
                attemptedToken,
                storedToken,
                SessionExpiryNotifier.isExpired(),
                refreshToken);

        switch (first) {
            case GIVE_UP:
                LoggerWrapper.i(TAG, "giving up on " + path + " : already retried after a refresh");
                return null;
            case RETRY_WITH_STORED_TOKEN:
                LoggerWrapper.i(TAG, "retrying " + path + " with a token refreshed by another call");
                return retryWith(response, storedToken);
            case GIVE_UP_ALREADY_LATCHED:
                LoggerWrapper.i(TAG, "giving up on " + path + " : session already known to be expired");
                return null;
            case GIVE_UP_AND_LATCH:
                LoggerWrapper.i(TAG, "giving up on " + path + " : no refresh token stored");
                discardDeadSession(prefs, "No refresh token stored");
                return null;
            default:
                break;
        }

        final RefreshOutcome outcome = refresh(
                refreshToken,
                prefs.get(SharedPrefsKey.PREF_KEY_USER_ID, ""),
                prefs.get(SharedPrefsKey.PREF_KEY_DEVICE_ID, ""),
                getUserIdType(prefs.get(SharedPrefsKey.PREF_USER_ID_TYPE, "")));

        switch (afterRefresh(outcome)) {
            case GIVE_UP_TRANSIENT:
                LoggerWrapper.i(TAG, "giving up on " + path + " : refresh unreachable : " + outcome.message);
                return null;
            case GIVE_UP_AND_LATCH:
                LoggerWrapper.i(TAG, "refresh refused for " + path + " : " + outcome.message);
                discardDeadSession(prefs, outcome.message);
                return null;
            default:
                break;
        }

        final String newSessionToken = outcome.data.getSessionToken();
        final String newRefreshToken = outcome.data.getRefreshToken();
        if (newRefreshToken != null && !newRefreshToken.isEmpty()) {
            prefs.put(SharedPrefsKey.PREF_KEY_REFRESH_TOKEN, newRefreshToken);
        }
        prefs.put(SharedPrefsKey.PREF_KEY_SESSION_TOKEN, newSessionToken);
        SessionExpiryNotifier.reset();

        LoggerWrapper.i(TAG, "refreshed session, retrying " + path);
        return retryWith(response, newSessionToken);
    }

    /**
     * Throws away credentials the server has told us are worthless, and latches the expiry.
     *
     * <p>Clearing them is what makes the conclusion outlive this process. The latch is in memory,
     * so on its own it would be forgotten at the next restart and the app would come back up
     * believing it was signed in - which is exactly how a dead session used to present as a
     * recurring sync error rather than as a prompt to sign in. An absent token is unambiguous:
     * every later launch reads it the same way.
     *
     * <p>Only reached on an outright refusal, never on an unreachable refresh endpoint, so this
     * cannot throw away a good session because the Wi-Fi dropped.
     */
    private void discardDeadSession(SharedPrefsHelper prefs, String reason) {
        prefs.clear(SharedPrefsKey.PREF_KEY_SESSION_TOKEN);
        prefs.clear(SharedPrefsKey.PREF_KEY_REFRESH_TOKEN);
        SessionExpiryNotifier.notifyExpired(reason);
    }

    /**
     * {@code header} rather than {@code addHeader}: the retry passes back through the
     * authenticating interceptor, and appending would send two Authorization headers.
     */
    private Request retryWith(Response response, String token) {
        return response.request().newBuilder()
                .header("Authorization", token)
                .build();
    }

    /** How often this request has been through the chain, counting the response in hand. */
    static int responseCount(Response response) {
        int count = 1;
        Response prior = response.priorResponse();
        while (prior != null) {
            count++;
            prior = prior.priorResponse();
        }
        return count;
    }

    private String getUserIdType(String userIdType) {
        if (userIdType == null) {
            return "";
        } else if (userIdType.equalsIgnoreCase("domainCustomer")) {
            return "3";
        } else if (userIdType.equalsIgnoreCase("woohooCustomer")) {
            return "4";
        } else {
            return "";
        }
    }

    /**
     * The result of asking for a new session token, with the two failure modes kept apart.
     * {@code unreachable} means the question got no answer; {@code data == null} while
     * {@code unreachable} is false means the answer was no.
     */
    static final class RefreshOutcome {
        final TokenRefreshData data;
        final boolean unreachable;
        final String message;

        private RefreshOutcome(TokenRefreshData data, boolean unreachable, String message) {
            this.data = data;
            this.unreachable = unreachable;
            this.message = message;
        }

        static RefreshOutcome granted(TokenRefreshData data) {
            return new RefreshOutcome(data, false, "ok");
        }

        static RefreshOutcome refused(String message) {
            return new RefreshOutcome(null, false, message);
        }

        static RefreshOutcome unreachable(String message) {
            return new RefreshOutcome(null, true, message);
        }
    }

    private RefreshOutcome refresh(String refreshToken, String userId, String deviceId, String userTypeId) {
        final JsonObject payload = new JsonObject();
        payload.addProperty("refreshToken", refreshToken);
        payload.addProperty("userId", userId);
        payload.addProperty("deviceId", deviceId);
        payload.addProperty("userTypeId", userTypeId);

        final Request request = new Request.Builder()
                .url(BuildConfig.WOOHOO_BASE_URL + "user/refreshToken")
                .post(RequestBody.create(JSON, payload.toString()))
                .build();

        // try-with-resources: the old code left every refresh response unclosed, leaking a
        // connection per attempt.
        try (Response response = REFRESH_CLIENT.newCall(request).execute()) {
            final ResponseBody body = response.body();
            final String raw = body == null ? null : body.string();

            if (raw == null || raw.isEmpty()) {
                return RefreshOutcome.refused(
                        "Refresh returned an empty body (HTTP " + response.code() + ")");
            }
            return parseRefresh(raw);
        } catch (Exception transportFailure) {
            return RefreshOutcome.unreachable(String.valueOf(transportFailure.getMessage()));
        }
    }

    /**
     * Parsing sits in its own try. A server answering with an HTML error page used to throw out of
     * {@code getAsJsonObject}, and a response with no status field used to throw out of unboxing
     * {@code getStatus()}. Neither is an IOException, so it escaped the Authenticator past every
     * error handler in the app and killed the calling thread instead of surfacing as a failed call.
     */
    static RefreshOutcome parseRefresh(String raw) {
        try {
            final JsonObject json = new JsonParser().parse(raw).getAsJsonObject();
            final TokenRefreshModel model = new Gson().fromJson(json, TokenRefreshModel.class);

            if (model == null) {
                return RefreshOutcome.refused("Refresh response could not be read");
            }

            final Integer status = model.getStatus();
            if (status == null || status != 200 || model.getData() == null) {
                final String message = model.getMessage();
                return RefreshOutcome.refused(
                        message == null || message.isEmpty()
                                ? "Refresh refused (status " + status + ")"
                                : message);
            }
            return RefreshOutcome.granted(model.getData());
        } catch (Exception malformed) {
            return RefreshOutcome.refused("Refresh response was not valid JSON");
        }
    }
}
