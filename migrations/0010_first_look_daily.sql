-- phase: expand
-- The free first look: one row per calling service and UTC day, counts only. No picture, no object reference,
-- no description of anybody is kept for an ordinary picture; a picture sent on is an ordinary review row.
CREATE TABLE vision_first_look_daily (
    requester     text COLLATE "C" NOT NULL,
    day           date NOT NULL,
    looked        integer NOT NULL DEFAULT 0,
    ordinary      integer NOT NULL DEFAULT 0,
    doubtful      integer NOT NULL DEFAULT 0,
    limited       integer NOT NULL DEFAULT 0,
    unavailable   integer NOT NULL DEFAULT 0,
    sent          integer NOT NULL DEFAULT 0,
    fine          integer NOT NULL DEFAULT 0,
    sex_acts      integer NOT NULL DEFAULT 0,
    minor_sexual  integer NOT NULL DEFAULT 0,
    cost_usd      numeric(12, 6) NOT NULL DEFAULT 0,
    PRIMARY KEY (requester, day),
    CONSTRAINT vision_first_look_daily_service CHECK (requester LIKE 'service:%')
);
