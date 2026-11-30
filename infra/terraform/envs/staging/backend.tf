# Remote state in the R2 bucket `heydovo-tfstate` (D-054), locked with a lock file (R2 evaluates
# conditional writes atomically). Encrypted at rest; it holds names and ids only, never a secret.
# The S3 endpoint (it contains the account id) and the credentials come from CI:
#   terraform init -backend-config="endpoints={s3=\"https://<account>.r2.cloudflarestorage.com\"}"
#   AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY in the environment.
terraform {
  backend "s3" {
    bucket       = "heydovo-tfstate"
    key          = "staging/terraform.tfstate"
    region       = "auto"
    use_lockfile = true

    skip_credentials_validation = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_s3_checksum            = true
    use_path_style              = true
  }
}
