import { type KeyboardEvent, useEffect, useState } from "react";
import type { ConnectionMode } from "../types/recording";
import { ConnectedTabs, useConnectedTabs } from "./components/ConnectedTabs";
import { ExportPanel } from "./components/ExportPanel";
import { RecentRecordings } from "./components/RecentRecordings";
import { RecordingHeader } from "./components/RecordingHeader";
import { Timeline } from "./components/Timeline";
import { RecordingProvider, useRecording } from "./context/RecordingContext";
import {
	nextSidePanelTab,
	readSidePanelTab,
	type SidePanelTab,
	writeSidePanelTab,
} from "./tabState";
import "./SidePanel.css";
import pkg from "../../package.json";

/**
 * Connection control. Online and reconnecting offer Disconnect, which also stops
 * the retries; paused offers Connect; unavailable keeps the retry icon.
 */
export function ConnectionStatusView({ mode }: { mode: ConnectionMode }) {
	const send = (type: "DISCONNECT_NATIVE" | "RECONNECT_NATIVE") => {
		chrome.runtime.sendMessage({ type }).catch((err) => {
			console.error(`[HTR NControl] ${type} failed:`, err);
		});
	};

	if (mode === "native") {
		return (
			<span
				className="connection-indicator online"
				title="Server connected (native messaging)"
			>
				<span className="ci-dot" />
				<span className="ci-label">Online</span>
				<button
					type="button"
					className="ci-toggle"
					onClick={() => send("DISCONNECT_NATIVE")}
					title="Disconnect from htrcli"
				>
					Disconnect
				</button>
			</span>
		);
	}

	if (mode === "disconnected") {
		return (
			<span
				className="connection-indicator reconnecting"
				title="Connection lost — retrying automatically"
			>
				<span className="ci-dot" />
				<span className="ci-label">Reconnecting...</span>
				<button
					type="button"
					className="ci-toggle"
					onClick={() => send("DISCONNECT_NATIVE")}
					title="Stop retrying and disconnect from htrcli"
				>
					Disconnect
				</button>
			</span>
		);
	}

	if (mode === "paused") {
		return (
			<span
				className="connection-indicator paused"
				title="Disconnected from htrcli by you"
			>
				<span className="ci-dot" />
				<span className="ci-label">Disconnected</span>
				<button
					type="button"
					className="ci-toggle"
					onClick={() => send("RECONNECT_NATIVE")}
					title="Connect to htrcli"
				>
					Connect
				</button>
			</span>
		);
	}

	// unavailable — native messaging host not available
	return (
		<span className="connection-indicator unavailable">
			<span className="ci-dot" />
			<span className="ci-label">Install htrcli</span>
			<button
				type="button"
				className="ci-retry"
				onClick={() => send("RECONNECT_NATIVE")}
				title="Native messaging host not detected — install htrcli and run 'htrcli serve'"
			>
				↻
			</button>
		</span>
	);
}

function ConnectionIndicator() {
	const { connectionStatus } = useRecording();
	return <ConnectionStatusView mode={connectionStatus} />;
}

function SidePanelContent() {
	// The panel is the whole UI now (there is no toolbar popup): two views,
	// Recording and Tabs. The selection is remembered so reopening the panel
	// returns to the last view instead of always resetting to Recording.
	const [activeTab, setActiveTab] = useState<SidePanelTab>(readSidePanelTab);
	const connectedTabs = useConnectedTabs();
	const connectedCount = connectedTabs.tabs.length;

	useEffect(() => {
		writeSidePanelTab(activeTab);
	}, [activeTab]);

	// Roving tabindex: Left/Right/Home/End move the selection and focus.
	const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
		const next = nextSidePanelTab(activeTab, event.key);
		if (!next) return;
		event.preventDefault();
		setActiveTab(next);
		document.getElementById(`sidepanel-tab-${next}`)?.focus();
	};

	return (
		<div className="sidepanel">
			<header className="sidepanel-header">
				<h1>HTR NControl</h1>
				<span className="sidepanel-version">v{pkg.version}</span>
				<ConnectionIndicator />
			</header>

			<div
				className="sidepanel-tabs"
				role="tablist"
				aria-label="Side panel view"
			>
				<button
					type="button"
					role="tab"
					id="sidepanel-tab-recording"
					aria-selected={activeTab === "recording"}
					aria-controls="sidepanel-panel-recording"
					className="sidepanel-tab"
					tabIndex={activeTab === "recording" ? 0 : -1}
					onClick={() => setActiveTab("recording")}
					onKeyDown={handleTabKeyDown}
				>
					Recording
				</button>
				<button
					type="button"
					role="tab"
					id="sidepanel-tab-tabs"
					aria-selected={activeTab === "tabs"}
					aria-controls="sidepanel-panel-tabs"
					className="sidepanel-tab"
					tabIndex={activeTab === "tabs" ? 0 : -1}
					onClick={() => setActiveTab("tabs")}
					onKeyDown={handleTabKeyDown}
				>
					Tabs
					{connectedCount > 0 && (
						<span className="sidepanel-tab-count">{connectedCount}</span>
					)}
				</button>
			</div>

			{/* Both panels stay mounted: switching views must not drop recording
			    state or reset the tab-registry polling. */}
			<div
				id="sidepanel-panel-recording"
				role="tabpanel"
				aria-labelledby="sidepanel-tab-recording"
				className="sidepanel-panel"
				hidden={activeTab !== "recording"}
			>
				<RecordingHeader />
				<Timeline />
				<RecentRecordings />
				<ExportPanel />
			</div>

			<div
				id="sidepanel-panel-tabs"
				role="tabpanel"
				aria-labelledby="sidepanel-tab-tabs"
				className="sidepanel-panel sidepanel-panel-tabs"
				hidden={activeTab !== "tabs"}
			>
				<ConnectedTabs {...connectedTabs} />
			</div>
		</div>
	);
}

export function SidePanel() {
	return (
		<RecordingProvider>
			<SidePanelContent />
		</RecordingProvider>
	);
}

export default SidePanel;
