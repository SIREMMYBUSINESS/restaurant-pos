package com.siremmybusiness.restaurantpos;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
        registerPlugin(LocalHubPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
