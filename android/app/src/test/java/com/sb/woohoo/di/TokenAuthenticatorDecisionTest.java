package com.sb.woohoo.di;

import static com.sb.woohoo.di.TokenAuthenticator.Decision;
import static com.sb.woohoo.di.TokenAuthenticator.RefreshOutcome;
import static com.sb.woohoo.di.TokenAuthenticator.afterRefresh;
import static com.sb.woohoo.di.TokenAuthenticator.beforeRefresh;
import static com.sb.woohoo.di.TokenAuthenticator.parseRefresh;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import com.sb.woohoo.data.TokenRefreshData;

import org.junit.Test;

/**
 * What a 401 should lead to.
 *
 * The bug these tests exist for shipped as a one-line else branch: when the refresh failed, the
 * authenticator retried the request with the same expired token. OkHttp reads a returned request
 * as "retry this", so the server answered 401, which called the authenticator again, which
 * refreshed again, which failed again. Every API call became roughly twenty requests and twenty
 * refresh POSTs before failing, and it failed with a message that had nothing to do with
 * authentication - which is how an expired session came to be reported on a room display as
 * "Syncing Error (Code-102). Please tap to connect Wi-Fi."
 *
 * The tests below are mostly about that loop: that nothing retries a rejected token, that a
 * refused refresh is remembered rather than re-asked, and that a network blip is not mistaken
 * for a dead credential.
 */
public class TokenAuthenticatorDecisionTest {

    private static final String DEAD = "dead-session-token";
    private static final String FRESH = "fresh-session-token";
    private static final String REFRESH = "a-refresh-token";

    private static TokenRefreshData data(String sessionToken) {
        TokenRefreshData d = new TokenRefreshData();
        d.setSessionToken(sessionToken);
        d.setRefreshToken("next-refresh-token");
        return d;
    }

    // ---------------------------------------------------------------- the loop

    /**
     * The regression. Preferences and the failed request hold the same dead token, there is a
     * refresh token to try, nothing is latched yet: the old code reached its else branch from
     * here and returned the dead token. The only acceptable answer is to go and refresh.
     */
    @Test
    public void asksForARefreshRatherThanReusingTheRejectedToken() {
        assertEquals(Decision.ATTEMPT_REFRESH,
                beforeRefresh(1, DEAD, DEAD, false, REFRESH));
    }

    /**
     * And when that refresh is refused, the answer is to stop - not to retry. This is the exact
     * pairing that used to loop: refresh refused, request retried anyway.
     */
    @Test
    public void stopsWhenTheRefreshIsRefused() {
        assertEquals(Decision.GIVE_UP_AND_LATCH,
                afterRefresh(RefreshOutcome.refused("Refresh Token is invalid")));
    }

    /**
     * No decision anywhere in the space may end in reusing the token that was just rejected. The
     * two retry outcomes name a different token by construction; this walks the inputs to show
     * none of them produces a retry when the only token available is the dead one.
     */
    @Test
    public void neverRetriesWhenTheOnlyTokenAvailableIsTheRejectedOne() {
        for (int responseCount = 1; responseCount <= 3; responseCount++) {
            for (boolean latched : new boolean[]{false, true}) {
                for (String refreshToken : new String[]{"", REFRESH}) {
                    Decision d = beforeRefresh(responseCount, DEAD, DEAD, latched, refreshToken);
                    assertFalse(
                            "retried a rejected token: responseCount=" + responseCount
                                    + " latched=" + latched + " refreshToken='" + refreshToken + "'",
                            d == Decision.RETRY_WITH_STORED_TOKEN
                                    || d == Decision.RETRY_WITH_NEW_TOKEN);
                }
            }
        }
    }

    /** One refresh per request chain. A second 401 after a refresh means the token is not at fault. */
    @Test
    public void givesUpOnceItHasAlreadyRetried() {
        assertEquals(Decision.GIVE_UP,
                beforeRefresh(TokenAuthenticator.MAX_ATTEMPTS, DEAD, FRESH, false, REFRESH));
    }

    /**
     * The retry ceiling outranks everything, including a stored token that looks newer - otherwise
     * a server that 401s whatever it is sent would keep this going round.
     */
    @Test
    public void theRetryCeilingOutranksAFresherStoredToken() {
        assertEquals(Decision.GIVE_UP,
                beforeRefresh(5, DEAD, FRESH, false, REFRESH));
    }

    // ------------------------------------------------- not asking twice

    /**
     * Once a refresh has been refused, later 401s must not each post their own. Without this the
     * app keeps a dead session alive as a permanent doubling of its own request volume.
     */
    @Test
    public void doesNotReAskAfterARefusalHasBeenLatched() {
        assertEquals(Decision.GIVE_UP_ALREADY_LATCHED,
                beforeRefresh(1, DEAD, DEAD, true, REFRESH));
    }

    /** Nothing to refresh with is the same dead end, and worth latching so nothing retries. */
    @Test
    public void latchesWhenThereIsNoRefreshTokenToTry() {
        assertEquals(Decision.GIVE_UP_AND_LATCH,
                beforeRefresh(1, DEAD, DEAD, false, ""));
        assertEquals(Decision.GIVE_UP_AND_LATCH,
                beforeRefresh(1, DEAD, DEAD, false, null));
    }

    // --------------------------------------------- the concurrent case

    /**
     * Several calls fail together when a session dies and queue on one lock. The first refreshes;
     * the rest find a newer token already stored and should use it. Re-refreshing would, on a
     * server that rotates tokens, invalidate the one the first call just obtained.
     */
    @Test
    public void usesATokenAnotherCallAlreadyRefreshed() {
        assertEquals(Decision.RETRY_WITH_STORED_TOKEN,
                beforeRefresh(1, DEAD, FRESH, false, REFRESH));
    }

    /** That shortcut applies even once expiry is latched: a real token beats a stale latch. */
    @Test
    public void prefersAStoredTokenOverALatchedExpiry() {
        assertEquals(Decision.RETRY_WITH_STORED_TOKEN,
                beforeRefresh(1, DEAD, FRESH, true, REFRESH));
    }

    /**
     * A request that carried no Authorization header at all - an endpoint the interceptor skipped,
     * or a call made before sign-in - is not evidence that the stored token is bad, so a stored
     * token is worth trying.
     */
    @Test
    public void triesTheStoredTokenWhenTheRequestCarriedNone() {
        assertEquals(Decision.RETRY_WITH_STORED_TOKEN,
                beforeRefresh(1, null, FRESH, false, REFRESH));
    }

    /** An empty stored token is not a newer token; it must not be retried as one. */
    @Test
    public void doesNotTreatAnEmptyStoredTokenAsFresh() {
        assertEquals(Decision.ATTEMPT_REFRESH,
                beforeRefresh(1, DEAD, "", false, REFRESH));
    }

    // ------------------------------------- refused versus unreachable

    /** A granted refresh is the happy path: retry, with the new token. */
    @Test
    public void retriesWithANewlyGrantedToken() {
        assertEquals(Decision.RETRY_WITH_NEW_TOKEN,
                afterRefresh(RefreshOutcome.granted(data(FRESH))));
    }

    /**
     * An unreachable refresh endpoint says nothing about whether the credentials are still good,
     * so it must not latch expiry. Latching here would sign the user out on every Wi-Fi hiccup.
     */
    @Test
    public void doesNotLatchExpiryWhenTheRefreshIsUnreachable() {
        assertEquals(Decision.GIVE_UP_TRANSIENT,
                afterRefresh(RefreshOutcome.unreachable("timeout")));
    }

    /** A 200 with no session token in it leaves the user just as stuck as an outright refusal. */
    @Test
    public void treatsAGrantWithNoTokenAsARefusal() {
        assertEquals(Decision.GIVE_UP_AND_LATCH,
                afterRefresh(RefreshOutcome.granted(data(null))));
        assertEquals(Decision.GIVE_UP_AND_LATCH,
                afterRefresh(RefreshOutcome.granted(data(""))));
    }

    // ------------------------------------------------ parsing the answer

    @Test
    public void readsAGrantedRefresh() {
        RefreshOutcome outcome = parseRefresh(
                "{\"status\":200,\"message\":\"ok\",\"data\":{\"sessionToken\":\"" + FRESH
                        + "\",\"refreshToken\":\"r2\",\"expiresIn\":\"3600\"}}");

        assertFalse(outcome.unreachable);
        assertNotNull(outcome.data);
        assertEquals(FRESH, outcome.data.getSessionToken());
    }

    /** The server's own wording is carried through, because it is the only clue in the log. */
    @Test
    public void keepsTheServersReasonForARefusal() {
        RefreshOutcome outcome = parseRefresh("{\"status\":401,\"message\":\"Refresh Token is invalid\"}");

        assertNull(outcome.data);
        assertFalse(outcome.unreachable);
        assertEquals("Refresh Token is invalid", outcome.message);
    }

    /**
     * An HTML error page from a proxy used to throw out of getAsJsonObject, and a body with no
     * status field used to throw out of unboxing Integer getStatus(). Neither is an IOException,
     * so it escaped the Authenticator past every error handler in the app. Both must now read as
     * an ordinary refusal.
     */
    @Test
    public void survivesAnswersThatAreNotTheExpectedJson() {
        for (String body : new String[]{
                "<html><head><title>502 Bad Gateway</title></head></html>",
                "{}",
                "{\"message\":\"no status field\"}",
                "[]",
                "null",
                "not json at all",
        }) {
            RefreshOutcome outcome = parseRefresh(body);
            assertNull("should not have been read as a grant: " + body, outcome.data);
            assertFalse("a malformed answer is a refusal, not a transport failure: " + body,
                    outcome.unreachable);
            assertNotNull(outcome.message);
        }
    }

    /** A refusal must never be mistaken for a grant just because the body parsed. */
    @Test
    public void doesNotAcceptDataAlongsideANonSuccessStatus() {
        RefreshOutcome outcome = parseRefresh(
                "{\"status\":401,\"message\":\"nope\",\"data\":{\"sessionToken\":\"" + FRESH + "\"}}");

        assertNull(outcome.data);
        assertEquals(Decision.GIVE_UP_AND_LATCH, afterRefresh(outcome));
    }

    @Test
    public void aRefusalAndAnUnreachableEndpointAreDistinguishable() {
        assertTrue(RefreshOutcome.unreachable("x").unreachable);
        assertFalse(RefreshOutcome.refused("x").unreachable);
        assertFalse(RefreshOutcome.granted(data(FRESH)).unreachable);
    }
}
