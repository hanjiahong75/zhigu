"""Exercise the actual SSE generator without network or persistent storage."""
import asyncio
import json
import unittest
from contextlib import aclosing
from unittest.mock import patch

from app.api.routes import api_quotes_stream
from app.services import quote_poller as quotes


class QuoteStreamTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.poller = quotes.QuotePoller()
        self.enterContext(patch.object(quotes, "_poller", self.poller))
        self.enterContext(patch.object(self.poller, "_load_watchlist_codes", return_value=[]))
        self.feed = self.enterContext(patch.object(quotes, "get_batch_quotes", return_value={}))

    async def subscribe(self, codes):
        response = await api_quotes_stream(codes, 5)
        return await self.enterAsyncContext(aclosing(response.body_iterator))

    async def read(self, stream):
        frame = await asyncio.wait_for(anext(stream), 1)
        return json.loads(frame[6:])["quotes"]

    async def test_new_subscription_wakes_sleeping_poller(self):
        self.feed.return_value = {"sz:000001": {"market": "sz", "code": "000001", "price": 10}}
        self.poller.start()
        self.addAsyncCleanup(self.poller.stop)
        await asyncio.sleep(0)
        stream = await self.subscribe("sz:000001")
        self.assertEqual(await self.read(stream), [])
        self.assertEqual((await self.read(stream))[0]["price"], 10)

    async def test_exact_keys_partial_outage_recovery_and_disconnect(self):
        a = await self.subscribe("000001")
        b = await self.subscribe("sh:000001")
        await self.read(a)
        await self.read(b)
        sz = {"market": "sz", "code": "000001", "price": 10}
        sh = {"market": "sh", "code": "000001", "price": 3000}
        for batch in ({"000001": sz, "sh:000001": sh}, {"sh:000001": sh}, {}, {"000001": sz}):
            self.feed.return_value = batch
            await self.poller._poll_once()
            self.assertEqual(await self.read(a), [sz] if "000001" in batch else [])
            self.assertEqual(await self.read(b), [sh] if "sh:000001" in batch else [])
        await a.aclose()
        await b.aclose()
        self.assertFalse(self.poller._codes)
        self.assertFalse(self.poller._queues)
        self.assertEqual(self.poller._interval, self.poller._default_interval)
