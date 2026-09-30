'use strict';

const PROTOCOL_VERSION = 2;

const EVENTS = {
    SLAVE_HELLO:        'slave:hello',
    SLAVE_HELLO_ACK:    'slave:hello-ack',
    SLAVE_IPS_UPDATED:  'slave:ips-updated',
    SLAVE_HEARTBEAT:    'slave:heartbeat',
    SLAVE_HEARTBEAT_ACK:'slave:heartbeat-ack',

    CREATE_CONNECTION:  'proxy:create-connection',
    CONNECTED:          'proxy:connected',
    REQUEST:            'proxy:request',
    CLIENT_DATA:        'proxy:client-data',
    SERVER_DATA:        'proxy:server-data',
    CLIENT_END:         'proxy:client-end',
    SERVER_END:         'proxy:server-end',
    CONNECTION_ERROR:   'proxy:connection-error',
    ABORT:              'proxy:abort'
};

const IP_SOURCE = {
    INTERFACE:   'interface',
    SYNTHESIZED: 'synthesized',
    CONFIGURED:  'configured'
};

module.exports = { PROTOCOL_VERSION, EVENTS, IP_SOURCE };
