# Existing GCP resources are imported. See docs/phase4-cloud-deployment.md.

terraform {
  required_version = ">= 1.5"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
  }
}

provider "google" {
  project = "mountainwindninja"
  region  = "us-central1"
  zone    = "us-central1-c"
}

resource "google_compute_network" "mwn_beta" {
  name                    = "mwn-beta"
  auto_create_subnetworks = false
  routing_mode            = "REGIONAL"
}

resource "google_compute_subnetwork" "mwn_beta_central" {
  name                     = "mwn-beta-central"
  ip_cidr_range            = "10.10.0.0/24"
  region                   = "us-central1"
  network                  = google_compute_network.mwn_beta.id
  private_ip_google_access = false
}

resource "google_compute_firewall" "mwn_allow_iap_ssh" {
  name          = "mwn-allow-iap-ssh"
  network       = google_compute_network.mwn_beta.id
  direction     = "INGRESS"
  source_ranges = ["35.235.240.0/20"]
  target_tags   = ["mwn-beta"]

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}

resource "google_compute_firewall" "mwn_allow_http_https" {
  name          = "mwn-allow-http-https"
  network       = google_compute_network.mwn_beta.id
  direction     = "INGRESS"
  source_ranges = ["0.0.0.0/0"]
  target_tags   = ["mwn-beta"]

  allow {
    protocol = "tcp"
    ports    = ["80", "443"]
  }
}

resource "google_compute_address" "mwn_beta_ip" {
  name         = "mwn-beta-ip"
  region       = "us-central1"
  address      = "35.255.59.130"
  address_type = "EXTERNAL"
  network_tier = "PREMIUM"
}

resource "google_compute_disk" "mwn_beta_data" {
  name = "mwn-beta-data"
  type = "pd-standard"
  size = 40
  zone = "us-central1-c"
}

resource "google_compute_resource_policy" "mwn_beta_data_daily" {
  name   = "mwn-beta-data-daily"
  region = "us-central1"

  snapshot_schedule_policy {
    schedule {
      daily_schedule {
        days_in_cycle = 1
        start_time    = "08:00"
      }
    }

    retention_policy {
      max_retention_days    = 7
      on_source_disk_delete = "APPLY_RETENTION_POLICY"
    }

    snapshot_properties {
      storage_locations = ["us-central1"]
      guest_flush       = false
    }
  }
}

resource "google_compute_disk_resource_policy_attachment" "mwn_beta_data_daily" {
  name = google_compute_resource_policy.mwn_beta_data_daily.name
  disk = google_compute_disk.mwn_beta_data.name
  zone = "us-central1-c"
}

resource "google_compute_instance" "mwn_beta" {
  name         = "mwn-beta"
  machine_type = "e2-standard-4"
  zone         = "us-central1-c"
  tags         = ["mwn-beta"]
  # Omitting this field makes Terraform propose replacing the VM.
  key_revocation_action_type = "NONE"

  metadata = {
    enable-osconfig = "TRUE"
  }

  boot_disk {
    auto_delete = true
    device_name = "mwn-beta"

    initialize_params {
      # Changing this image forces a new VM and deletes the current boot disk.
      image = "projects/ubuntu-os-cloud/global/images/ubuntu-2404-noble-amd64-v20261222"
      size  = 30
      type  = "pd-standard"
    }
  }

  attached_disk {
    source      = google_compute_disk.mwn_beta_data.id
    device_name = "mwn-beta-data"
  }

  network_interface {
    network    = google_compute_network.mwn_beta.id
    subnetwork = google_compute_subnetwork.mwn_beta_central.id
    network_ip = "10.10.0.2"

    access_config {
      nat_ip       = google_compute_address.mwn_beta_ip.address
      network_tier = "PREMIUM"
    }
  }

  scheduling {
    automatic_restart   = true
    on_host_maintenance = "MIGRATE"
    preemptible         = false
    provisioning_model  = "STANDARD"
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }
}
